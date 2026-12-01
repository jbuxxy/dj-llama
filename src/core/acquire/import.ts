import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import { type AudioFormat, inRange, type QualityRange, type QualityTier, tierOf } from './quality'

// Import step: verify a downloaded file is real audio of the expected song
// and quality, tag it, and file it into the music library using the exact
// layout Lidarr already uses there (so both can coexist during the switch):
//   {Artist}/({Year}) {Album}/{Artist}_{Album}_{NN}_{Title}.{ext}
// with {DD}-{NN} on multi-disc albums -- read from this install's Lidarr
// naming config on 2026-12-01 (standard/multiDiscTrackFormat, smart colons).

export type TrackMeta = {
  artistName: string
  albumArtist?: string
  albumTitle: string
  title: string
  trackNumber?: number
  discNumber?: number
  discCount?: number
  year?: string
  isrc?: string
  coverUrl?: string
  releaseGroupMbid?: string
  albumArtistMbid?: string
}

export type ProbeResult = AudioFormat & {
  durationMs: number
  tags: Record<string, string>
}

// --- naming ---------------------------------------------------------------

/**
 * Lidarr's file-name cleaning: smart colon replacement (": " -> " - ",
 * ":" -> "-") then its bad-character table (\ / -> +, ? -> !, * -> -, and
 * < > | " dropped). Trailing dots/spaces are trimmed (illegal on SMB shares).
 */
export function cleanName(value: string): string {
  return value
    .replace(/: /g, ' - ')
    .replace(/:/g, '-')
    .replace(/[\\/]/g, '+')
    .replace(/\?/g, '!')
    .replace(/\*/g, '-')
    .replace(/[<>|"]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.\s]+$/, '')
    .trim()
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** Path relative to the music root, e.g. "Offset/(2025) KIARI/Offset_KIARI_05_Different Species.mp3". */
export function libraryRelativePath(meta: TrackMeta, ext: string): string {
  const artist = cleanName(meta.albumArtist ?? meta.artistName)
  const album = cleanName(meta.albumTitle)
  const year = meta.year?.slice(0, 4)
  const albumDir = year ? `(${year}) ${album}` : album
  const track = meta.trackNumber ?? 1
  const num =
    (meta.discCount ?? 1) > 1 ? `${pad2(meta.discNumber ?? 1)}-${pad2(track)}` : pad2(track)
  const file = `${artist}_${album}_${num}_${cleanName(meta.title)}.${ext.replace(/^\./, '')}`
  return join(artist, albumDir, file)
}

/**
 * A folder name that only differs by dash/apostrophe style or case counts
 * as the same folder -- reuse it instead of creating a near-duplicate (the
 * library had "T‐R‐O‐U‐B‐L‐E" and "T-R-O-U-B-L-E" side by side).
 */
async function resolveExistingDir(parent: string, wanted: string): Promise<string> {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
  const key = normalize(wanted)
  const match = entries.find((e) => e.isDirectory() && normalize(e.name) === key)
  return match ? match.name : wanted
}

export async function resolveLibraryPath(musicRoot: string, relative: string): Promise<string> {
  const [artistDir, albumDir, file] = relative.split('/') as [string, string, string]
  const artist = await resolveExistingDir(musicRoot, artistDir)
  const album = await resolveExistingDir(join(musicRoot, artist), albumDir)
  return join(musicRoot, artist, album, file)
}

// --- probing --------------------------------------------------------------

export function probe(path: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(new Error(`Not a readable audio file: ${errMsg(err)}`))
          return
        }
        const info = JSON.parse(stdout) as {
          streams?: Array<{
            codec_type: string
            codec_name: string
            bit_rate?: string
            bits_per_raw_sample?: string
            sample_fmt?: string
          }>
          format?: { duration?: string; bit_rate?: string; tags?: Record<string, string> }
        }
        const audio = info.streams?.find((s) => s.codec_type === 'audio')
        if (!audio) {
          reject(new Error('File has no audio stream'))
          return
        }
        const bitDepth =
          Number(audio.bits_per_raw_sample) ||
          (audio.sample_fmt?.startsWith('s32')
            ? 24
            : audio.sample_fmt?.startsWith('s16')
              ? 16
              : undefined)
        const kbps = Number(audio.bit_rate ?? info.format?.bit_rate) / 1000
        const tags: Record<string, string> = {}
        for (const [k, v] of Object.entries(info.format?.tags ?? {})) tags[k.toLowerCase()] = v
        resolve({
          codec: audio.codec_name,
          bitrateKbps: Number.isFinite(kbps) && kbps > 0 ? Math.round(kbps) : undefined,
          bitDepth,
          durationMs: Math.round(Number(info.format?.duration ?? 0) * 1000),
          tags,
        })
      },
    )
  })
}

export type VerifyResult = { ok: true; tier: QualityTier } | { ok: false; reason: string }

/**
 * Real-file checks after download: decodable audio, the right length, and a
 * true quality inside the range (a Soulseek "FLAC" that is really a lossy
 * transcode at a low bitrate is caught here by its actual stream, not its name).
 */
export function verifyDownloaded(
  p: ProbeResult,
  opts: { range: QualityRange; expectedDurationMs?: number; toleranceMs?: number },
): VerifyResult {
  const tier = tierOf(p)
  if (!tier)
    return { ok: false, reason: `quality too low (${p.codec} ${p.bitrateKbps ?? '?'} kbps)` }
  if (!inRange(tier, opts.range))
    return { ok: false, reason: `quality ${tier} is outside the allowed range` }
  if (p.durationMs < 20_000) return { ok: false, reason: 'file is too short to be the song' }
  // Different masters of the same recording drift by a few seconds (Celebrate!
  // "Morning Star": 229 s on Apple, 234 s on a real rip), so the margin grows
  // with length: the larger of 3 s or 2.5%. Radio edits vs album versions
  // still differ by far more than that.
  const tol =
    opts.toleranceMs ?? Math.max(3_000, Math.round((opts.expectedDurationMs ?? 0) * 0.025))
  if (opts.expectedDurationMs && Math.abs(p.durationMs - opts.expectedDurationMs) > tol) {
    return {
      ok: false,
      reason: `length ${Math.round(p.durationMs / 1000)}s doesn't match the expected ${Math.round(opts.expectedDurationMs / 1000)}s`,
    }
  }
  return { ok: true, tier }
}

// --- tagging + placing ----------------------------------------------------

async function fetchCover(url: string, dest: string): Promise<string | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    await writeFile(dest, Buffer.from(await res.arrayBuffer()))
    return dest
  } catch {
    return null
  }
}

// MusicBrainz ids under the names Picard and Lidarr write: ID3 TXXX
// descriptions for MP3/M4A, Vorbis comment keys for FLAC/Ogg/Opus.
function mbTagNames(ext: string) {
  return /^\.?(flac|ogg|opus)$/i.test(ext)
    ? { rg: 'MUSICBRAINZ_RELEASEGROUPID', albumArtist: 'MUSICBRAINZ_ALBUMARTISTID' }
    : { rg: 'MusicBrainz Release Group Id', albumArtist: 'MusicBrainz Album Artist Id' }
}

export function tagArgs(meta: TrackMeta, ext = ''): string[] {
  const mb = mbTagNames(ext)
  const m: Array<[string, string | undefined]> = [
    ['artist', meta.artistName],
    ['album_artist', meta.albumArtist ?? meta.artistName],
    ['album', meta.albumTitle],
    ['title', meta.title],
    ['track', meta.trackNumber != null ? String(meta.trackNumber) : undefined],
    ['disc', meta.discNumber != null ? String(meta.discNumber) : undefined],
    ['date', meta.year],
    ['ISRC', meta.isrc],
    [mb.rg, meta.releaseGroupMbid],
    [mb.albumArtist, meta.albumArtistMbid],
  ]
  return m.flatMap(([k, v]) => (v ? ['-metadata', `${k}=${v}`] : []))
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-v', 'error', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    proc.stderr.on('data', (d) => {
      stderr += String(d)
    })
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`ffmpeg failed: ${stderr.trim().split('\n').pop() ?? code}`)),
    )
  })
}

/** Tag `src` (stream copy, no re-encode) into `dest`, embedding cover art when available. */
export async function writeTagged(
  src: string,
  dest: string,
  meta: TrackMeta,
  workDir: string,
): Promise<void> {
  const cover = meta.coverUrl ? await fetchCover(meta.coverUrl, join(workDir, 'cover.jpg')) : null
  const ext = extname(dest).toLowerCase()
  const canEmbed = cover && ['.mp3', '.flac', '.m4a'].includes(ext)
  const args = canEmbed
    ? [
        '-i',
        src,
        '-i',
        cover,
        '-map',
        '0:a',
        '-map',
        '1:v',
        '-c',
        'copy',
        '-disposition:v',
        'attached_pic',
      ]
    : ['-i', src, '-map', '0:a', '-c', 'copy']
  if (ext === '.mp3') args.push('-id3v2_version', '3')
  // MP4 can only take custom keys by switching every tag to mdta atoms,
  // which players read poorly; its MusicBrainz ids live in library_tracks.
  const tagMeta =
    ext === '.m4a' ? { ...meta, releaseGroupMbid: undefined, albumArtistMbid: undefined } : meta
  await runFfmpeg([...args, ...tagArgs(tagMeta, ext), dest])
}

/** Move across filesystems (downloads and the library are separate mounts). */
export async function moveFile(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  try {
    await rename(src, dest)
  } catch {
    await copyFile(src, dest)
    await unlink(src)
  }
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

/**
 * Decodes the whole file and fails on any decoder error -- catches truncated
 * or corrupt downloads (a stalled Soulseek transfer, a broken stream) that
 * still probe fine from their header, before they ever reach the library.
 */
export function decodesCleanly(
  path: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', ['-v', 'error', '-xerror', '-i', path, '-f', 'null', '-'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    proc.stderr.on('data', (d) => {
      stderr += String(d)
    })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 120_000)
    proc.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, reason: `could not run ffmpeg: ${errMsg(err)}` })
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0 && !stderr.trim()) resolve({ ok: true })
      else
        resolve({
          ok: false,
          reason: `corrupt or truncated audio (${stderr.trim().split('\n')[0] ?? code})`,
        })
    })
  })
}
