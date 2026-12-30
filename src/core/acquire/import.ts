import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import { type AudioFormat, inRange, type QualityRange, type QualityTier, tierOf } from './quality'

// Import step: verify a downloaded file is real audio of the expected song
// and quality, tag it, and file it into the music library using the exact
// layout the existing library uses (carried over from Lidarr's naming
// config, 2026-12-01, so old and new folders match):
//   {Artist}/({Year}) {Album}/{Artist}_{Album}_{NN}_{Title}.{ext}
// with {DD}-{NN} on multi-disc albums (smart colons).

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
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-protocol_whitelist',
        'file',
        path,
      ],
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
            tags?: Record<string, string>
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
        // Ogg/Opus keep their tags on the stream, everything else on the
        // container; the container's win when both have one.
        const tags: Record<string, string> = {}
        for (const [k, v] of Object.entries(audio.tags ?? {})) tags[k.toLowerCase()] = v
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
  opts: {
    range: QualityRange
    expectedDurationMs?: number
    toleranceMs?: number
    /** The file carries the wanted ISRC: the same recording, another master. */
    sameRecording?: boolean
  },
): VerifyResult {
  const tier = tierOf(p)
  if (!tier)
    return { ok: false, reason: `quality too low (${p.codec} ${p.bitrateKbps ?? '?'} kbps)` }
  if (!inRange(tier, opts.range))
    return { ok: false, reason: `quality ${tier} is outside the allowed range` }
  const expected = opts.expectedDurationMs ?? 0
  // Intros, skits and outros are legitimately short; only a file far shorter
  // than the song (or under 20 s when the length is unknown) is a clip.
  const floor = expected ? Math.min(20_000, expected / 2) : 20_000
  if (p.durationMs < floor) return { ok: false, reason: 'file is too short to be the song' }
  // Different masters of the same recording drift by a few seconds (Celebrate!
  // "Morning Star": 229 s on Apple, 234 s on a real rip), so the margin grows
  // with length: the larger of 3 s or 2.5%. Radio edits vs album versions
  // still differ by far more than that. Short tracks (under a minute: skits,
  // intros, outros) differ by more between editions (Dr. Dre "Outro": 20 s on
  // Apple, 26 s on Deezer), so they get 8 s.
  // The same recording by ISRC drifts further between stores' masters
  // (Terry Dexter "You'll Never Miss Me": 264 s on Apple, 271 s on Deezer);
  // an edit is a different recording with its own ISRC, so it still fails.
  const tol =
    opts.toleranceMs ??
    Math.max(
      3_000,
      Math.round(expected * 0.025),
      expected && expected < 60_000 ? 8_000 : 0,
      opts.sameRecording ? Math.max(10_000, Math.round(expected * 0.05)) : 0,
    )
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

/**
 * A downloaded file as ffmpeg input, read as a local file only: a "song" that
 * is really a playlist (HLS, concat) can't make ffmpeg open other files or URLs.
 */
export const localInput = (path: string) => ['-protocol_whitelist', 'file', '-i', path]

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
        ...localInput(src),
        ...localInput(cover),
        '-map',
        '0:a',
        '-map',
        '1:v',
        '-c',
        'copy',
        '-disposition:v',
        'attached_pic',
      ]
    : [...localInput(src), '-map', '0:a', '-c', 'copy']
  if (ext === '.mp3') args.push('-id3v2_version', '3')
  // MP4 can only take custom keys by switching every tag to mdta atoms,
  // which players read poorly; its MusicBrainz ids live in library_tracks.
  const tagMeta =
    ext === '.m4a' ? { ...meta, releaseGroupMbid: undefined, albumArtistMbid: undefined } : meta
  await runFfmpeg([...args, ...tagArgs(tagMeta, ext), dest])
}

/**
 * One file's audio with another's tags and cover, no re-encode: how a better
 * copy takes an album track's place.
 */
export async function writeWithTagsOf(
  audio: string,
  tagsFrom: string,
  coverFrom: string | null,
  dest: string,
  meta: TrackMeta,
): Promise<void> {
  const ext = extname(dest).toLowerCase()
  const cover = ['.mp3', '.flac', '.m4a'].includes(ext) ? coverFrom : null
  const args = [...localInput(audio), ...localInput(tagsFrom)]
  if (cover) args.push(...localInput(cover))
  args.push('-map', '0:a:0')
  if (cover) args.push('-map', '2:v:0', '-disposition:v', 'attached_pic')
  args.push('-c', 'copy', '-map_metadata', '1')
  // Loudness was measured on the other file's audio.
  for (const k of ['TRACK_GAIN', 'TRACK_PEAK', 'ALBUM_GAIN', 'ALBUM_PEAK']) {
    args.push('-metadata', `REPLAYGAIN_${k}=`)
  }
  if (ext === '.mp3') args.push('-id3v2_version', '3')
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

const AUDIO_FILE = /\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff?|wma|ape|wv)$/i

/** A song in the same place under the same name but another extension ("01 Song.m4a" for "01 Song.mp3"). */
export async function sameNameSong(path: string): Promise<string | null> {
  const stem = (p: string) => p.slice(0, p.length - extname(p).length)
  const own = basename(path)
  const names = await readdir(dirname(path)).catch(() => [] as string[])
  const twin = names.find((n) => n !== own && stem(n) === stem(own) && AUDIO_FILE.test(n))
  return twin ? join(dirname(path), twin) : null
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
    const proc = spawn(
      'ffmpeg',
      ['-v', 'error', '-xerror', ...localInput(path), '-f', 'null', '-'],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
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

const END_SLACK_S = 1.5

/**
 * Whether a file already in the library plays from start to end. Unlike
 * decodesCleanly it ignores the last moments, where many older MP3s carry a
 * few stray bytes that a strict decode calls corrupt, and it fails a file
 * that stops short of `durationMs`, which can decode without any error.
 */
export async function playsThrough(
  path: string,
  durationMs: number | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const until = (durationMs ?? 0) / 1000 - END_SLACK_S
  if (until <= 0) return decodesCleanly(path)
  return new Promise((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        ...['-v', 'error', '-nostdin', '-xerror', ...localInput(path)],
        ...['-map', '0:a:0', '-t', String(until), '-progress', 'pipe:1', '-f', 'null', '-'],
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let progress = ''
    let stderr = ''
    proc.stdout.on('data', (d) => {
      progress = (progress + String(d)).slice(-2_000)
    })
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
      if (code !== 0 || stderr.trim()) {
        // Without the decoder's memory address.
        const first = stderr
          .trim()
          .split('\n')[0]
          ?.replace(/^\[[^\]]*\]\s*/, '')
        return resolve({ ok: false, reason: `the audio is damaged (${first || code})` })
      }
      const played = Number([...progress.matchAll(/out_time_us=(\d+)/g)].at(-1)?.[1] ?? 0) / 1e6
      resolve(
        played >= until - 0.5
          ? { ok: true }
          : { ok: false, reason: `it stops after ${Math.round(played)} seconds` },
      )
    })
  })
}

/** Mean loudness (dB) of a narrow band around `hz`, over a 20 s slice. */
function bandLevel(path: string, hz: number): Promise<number | null> {
  const bp = `bandpass=f=${hz}:width_type=h:w=800`
  return new Promise((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        '-v',
        'info',
        '-ss',
        '30',
        '-t',
        '20',
        ...localInput(path),
        '-af',
        `${bp},${bp},volumedetect`,
        '-f',
        'null',
        '-',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let stderr = ''
    proc.stderr.on('data', (d) => {
      stderr += String(d)
    })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 60_000)
    proc.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    proc.on('close', () => {
      clearTimeout(timer)
      const m = stderr.match(/mean_volume:\s*(-?[\d.]+|-inf) dB/)
      resolve(m ? (m[1] === '-inf' ? -120 : Number(m[1])) : null)
    })
  })
}

const PROFILE_HZ = [12_000, 14_000, 15_500, 16_500, 17_500, 18_500, 19_500]

/**
 * A lossy encoder leaves a brick wall: one band at normal level, the next
 * near silence. Real recordings fade out gradually. Calibrated 2026-12-01 on
 * the library's own FLACs (largest step 9.3 dB, never into silence) against
 * MP3-made-FLAC fakes (128-256 kbps: 12-24 dB steps into silence; 320 kbps
 * fakes are undetectable this way and close to transparent anyway).
 */
export function hasLossyCliff(levels: number[]): boolean {
  for (let i = 1; i < levels.length; i++) {
    const prev = levels[i - 1] as number
    const cur = levels[i] as number
    if (prev - cur >= 10 && cur <= -75) return true
  }
  return false
}

/**
 * A "lossless" file that was made from a lossy one. Null when it can't be
 * measured (the track is too quiet up high to tell).
 */
export async function looksTranscoded(
  path: string,
): Promise<{ suspect: boolean; levels: number[] } | null> {
  const levels: number[] = []
  for (const hz of PROFILE_HZ) {
    const v = await bandLevel(path, hz)
    if (v == null) return null
    levels.push(v)
  }
  // Everything above 12 kHz already near silence: nothing to judge by.
  if ((levels[0] as number) < -70) return null
  return { suspect: hasLossyCliff(levels), levels }
}
