import { execFile, spawn } from 'node:child_process'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import PQueue from 'p-queue'
import { sameAlbum } from '@/core/catalog/album-title'
import { cachedCatalog } from '@/core/catalog/cache'
import { artistCreditMatches, foldAccents, searchTitle, titleMatches } from '@/core/catalog/match'
import { stripFeaturing } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import { BotCheckError } from '../resilience'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from '../types'

// YouTube source, replacing the lidatube container: YouTube Music search via
// the ytmusicapi bridge (album first for album fetches, then songs -- the
// same order lidatube used), downloads via yt-dlp. Always the 'standard'
// tier (~128 kbps AAC, taken as-is with no re-encode), and the lowest
// source priority: used when Deezer and Soulseek both miss -- which is
// exactly the regional/new music (BabyNyca, Sonsi) the others lack.

const PYTHON = process.env.YOUTUBE_MUSIC_SCRAPER_PYTHON ?? 'python3'
const BRIDGE = process.env.YOUTUBE_MUSIC_BRIDGE_SCRIPT ?? '/app/youtube_music_bridge.py'
const YTDLP = process.env.YTDLP_PATH ?? 'yt-dlp'
const DURATION_TOLERANCE_S = 3
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000
// Long enough for a busy machine: starting yt-dlp takes over 10 s under load.
const VERSION_TIMEOUT_MS = 60_000
const queue = new PQueue({ concurrency: 2 })
// One download at a time with a pause after each, whichever songs or albums
// they are for, so a long album doesn't hammer YouTube.
const downloads = new PQueue({ concurrency: 1 })
const DOWNLOAD_GAP_MS = 10_000
let nextDownloadAt = 0
const BOT_CHECK = /not a bot/i

export type BridgeSong = {
  videoId: string
  title: string
  artists: string[]
  albumTitle?: string | null
  albumId?: string | null
  durationSeconds?: number | null
  videoType?: string | null
  trackNumber?: number | null
  coverUrl?: string | null
}
export type BridgeAlbumHit = {
  browseId: string
  title: string
  artists: string[]
  type?: string
  year?: string
}
export type BridgeAlbum = {
  title: string
  artists: string[]
  year?: string
  coverUrl?: string
  tracks: BridgeSong[]
}

// What a pasted link may hand yt-dlp and the bridge: ids only, never options.
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const BROWSE_ID = /^MPRE[A-Za-z0-9_-]{5,60}$/

/** One call to the ytmusicapi bridge (also the catalog's YouTube Music fallback). */
export function bridge<T>(args: string[]): Promise<T> {
  return cachedCatalog('youtube', args.join(' '), () => bridgeNow<T>(args))
}

function bridgeNow<T>(args: string[]): Promise<T> {
  return queue.add(
    () =>
      new Promise<T>((resolve, reject) => {
        execFile(
          PYTHON,
          [BRIDGE, ...args],
          { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) {
              let message = stderr.trim() || errMsg(err)
              try {
                message = (JSON.parse(stderr) as { error?: string }).error ?? message
              } catch {}
              reject(new Error(`YouTube Music: ${message}`))
              return
            }
            try {
              resolve(JSON.parse(stdout) as T)
            } catch (parseErr) {
              reject(new Error(`YouTube Music bridge returned invalid JSON: ${errMsg(parseErr)}`))
            }
          },
        )
      }),
  ) as Promise<T>
}

export function songMatches(
  song: BridgeSong,
  wanted: { artistName: string; title: string; durationMs?: number },
) {
  if (!artistCreditMatches(song.artists.join(', '), wanted.artistName)) return false
  if (!titleMatches(song.title, wanted.title)) return false
  if (wanted.durationMs && song.durationSeconds) {
    return Math.abs(song.durationSeconds - wanted.durationMs / 1000) <= DURATION_TOLERANCE_S
  }
  return true
}

/** The same title on the wanted album, whoever it's credited to, at the same length. */
export function songOnAlbum(
  song: BridgeSong,
  wanted: { title: string; albumTitle: string; durationMs?: number },
) {
  if (!wanted.durationMs || !song.durationSeconds) return false
  if (!sameAlbum(song.albumTitle, wanted.albumTitle)) return false
  if (!titleMatches(song.title, wanted.title)) return false
  return Math.abs(song.durationSeconds - wanted.durationMs / 1000) <= DURATION_TOLERANCE_S
}

/** Official audio ("ATV") before music videos, which can carry intros/skits. */
const officialFirst = (a: BridgeSong, b: BridgeSong) =>
  Number(b.videoType === 'MUSIC_VIDEO_TYPE_ATV') - Number(a.videoType === 'MUSIC_VIDEO_TYPE_ATV')

export function createYoutubeSource(opts: { gapMs?: number } = {}): AcquireSource {
  const gapMs = opts.gapMs ?? DOWNLOAD_GAP_MS
  function query(...parts: string[]) {
    // Punctuation is stripped: YouTube treats "-word" as an exclusion
    // operator, so "Cypher A -RAPSTAR 2026-" hid the very song searched for.
    return parts
      .map((p, i) => (i === 1 ? searchTitle(p) : foldAccents(stripFeaturing(p))))
      .join(' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  function downloadVideo(videoId: string, dest: string): Promise<string> {
    return downloads.add(async () => {
      const wait = nextDownloadAt - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      try {
        return await downloadVideoNow(videoId, dest)
      } finally {
        nextDownloadAt = Date.now() + gapMs
      }
    }) as Promise<string>
  }

  async function downloadVideoNow(videoId: string, dest: string): Promise<string> {
    const outTemplate = `${dest}.%(ext)s`
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        YTDLP,
        [
          '-f',
          'bestaudio[ext=m4a]/bestaudio',
          '--no-playlist',
          // YouTube extraction needs a JS runtime (yt-dlp EJS); Bun is already
          // in the image, so point yt-dlp at the one running DJ Llama.
          '--js-runtimes',
          `bun:${process.execPath}`,
          '--no-progress',
          '--quiet',
          '-o',
          outTemplate,
          `https://music.youtube.com/watch?v=${videoId}`,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let stderr = ''
      proc.stderr.on('data', (d) => {
        stderr += String(d)
      })
      const timer = setTimeout(() => proc.kill('SIGKILL'), DOWNLOAD_TIMEOUT_MS)
      proc.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      proc.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else if (BOT_CHECK.test(stderr)) reject(new BotCheckError('YouTube'))
        else reject(new Error(`yt-dlp failed (${code}): ${stderr.trim().split('\n').pop() ?? ''}`))
      })
    })
    const dir = dest.slice(0, dest.lastIndexOf('/'))
    const prefix = dest.slice(dest.lastIndexOf('/') + 1)
    const file = (await readdir(dir)).find(
      (f) => f.startsWith(`${prefix}.`) && !f.endsWith('.part'),
    )
    if (!file) throw new Error('yt-dlp finished but produced no file')
    return join(dir, file)
  }

  function songCandidate(hit: BridgeSong): SourceCandidate {
    return {
      source: 'youtube',
      tier: 'standard',
      label: `YouTube Music: ${hit.artists.join(', ')} - ${hit.title}`,
      ref: {
        coverUrl: hit.coverUrl ?? undefined,
        albumId: hit.albumId ?? undefined,
        videos: [
          { videoId: hit.videoId, title: hit.title, artists: hit.artists, album: hit.albumTitle },
        ],
      },
      detail: {
        artistName: hit.artists.join(', '),
        title: hit.title,
        albumTitle: hit.albumTitle ?? undefined,
        durationMs: hit.durationSeconds ? hit.durationSeconds * 1000 : undefined,
      },
    }
  }

  function albumRef(album: BridgeAlbum, playable: BridgeSong[]): Record<string, unknown> {
    return {
      albumTitle: album.title,
      year: album.year,
      coverUrl: album.coverUrl,
      videos: playable.map((t) => ({
        videoId: t.videoId,
        title: t.title,
        artists: t.artists,
        trackNumber: t.trackNumber,
      })),
    }
  }

  return {
    id: 'youtube',

    async deliverable() {
      return ['standard']
    },

    async search(wanted) {
      if (wanted.kind === 'track') {
        const res = await bridge<{ songs: BridgeSong[] }>([
          'search',
          query(wanted.artistName, wanted.title),
          '--limit',
          '20',
        ])
        let hit = res.songs.filter((s) => songMatches(s, wanted)).sort(officialFirst)[0]
        // Credited to someone else (a soundtrack under its composer): the
        // same title on the same album, at the right length, is the song.
        // Only with a known length: without it, any same-named song on a
        // same-named single would pass (".wavrunner - GAY" is not "Gauntlet. - Gay").
        if (!hit && wanted.albumTitle && wanted.durationMs) {
          const byAlbum = await bridge<{ songs: BridgeSong[] }>([
            'search',
            query(wanted.albumTitle, wanted.title),
            '--limit',
            '20',
          ])
          hit = byAlbum.songs
            .filter((s) => songOnAlbum(s, wanted as Wanted & { albumTitle: string }))
            .sort(officialFirst)[0]
        }
        // The album + title query can bury it ("Pirates of the Caribbean
        // Various Pirates" missed Paul Frees' track); the title on its own
        // finds it. Same album/title/length check, so no looser.
        if (!hit && wanted.albumTitle && wanted.durationMs) {
          const byTitle = await bridge<{ songs: BridgeSong[] }>([
            'search',
            query('', wanted.title),
            '--limit',
            '20',
          ])
          hit = byTitle.songs
            .filter((s) => songOnAlbum(s, wanted as Wanted & { albumTitle: string }))
            .sort(officialFirst)[0]
        }
        if (!hit) return []
        const credit = hit.artists.join(', ')
        return [
          {
            source: 'youtube',
            tier: 'standard',
            label: `YouTube Music: ${credit} - ${hit.title}`,
            ref: {
              // Found on its album under another credit: tag it as the source credits it.
              ...(artistCreditMatches(credit, wanted.artistName) ? {} : { creditedArtist: credit }),
              coverUrl: hit.coverUrl ?? undefined,
              albumId: hit.albumId ?? undefined,
              videos: [
                {
                  videoId: hit.videoId,
                  title: hit.title,
                  artists: hit.artists,
                  album: hit.albumTitle,
                },
              ],
            },
          },
        ]
      }

      const res = await bridge<{ albums: BridgeAlbumHit[] }>([
        'search',
        query(wanted.artistName, wanted.title),
        '--kind',
        'albums',
        '--limit',
        '10',
      ])
      const hit = res.albums.find(
        (a) =>
          titleMatches(a.title, wanted.title) &&
          artistCreditMatches(a.artists.join(', '), wanted.artistName),
      )
      if (!hit) return []
      const album = await bridge<BridgeAlbum>(['album', hit.browseId])
      if (
        wanted.wantedTrackTitle &&
        !album.tracks.some((t) => titleMatches(t.title, wanted.wantedTrackTitle as string))
      ) {
        return []
      }
      const playable = album.tracks.filter((t) => t.videoId)
      if (playable.length === 0) return []
      return [
        {
          source: 'youtube',
          tier: 'standard',
          label: `YouTube Music album: ${album.title} (${playable.length} tracks)`,
          ref: {
            albumTitle: album.title,
            year: album.year,
            coverUrl: album.coverUrl,
            videos: playable.map((t) => ({
              videoId: t.videoId,
              title: t.title,
              artists: t.artists,
              trackNumber: t.trackNumber,
            })),
          },
        },
      ]
    },

    async download(candidate: SourceCandidate, destDir, onProgress) {
      // A manually chosen album carries only its id.
      if (!candidate.ref.videos && typeof candidate.ref.browseId === 'string') {
        const album = await bridge<BridgeAlbum>(['album', candidate.ref.browseId])
        const playable = album.tracks.filter((t) => t.videoId)
        if (playable.length === 0)
          throw new Error('That YouTube Music album has no playable tracks')
        candidate = { ...candidate, ref: albumRef(album, playable) }
      }
      const videos = candidate.ref.videos as Array<{
        videoId: string
        title: string
        artists: string[]
        album?: string | null
        trackNumber?: number | null
      }>
      await mkdir(destDir, { recursive: true })
      const ref = { ...candidate.ref }
      // A song hit carries only a small thumbnail and no year: read its album
      // for the release year, full artwork, album artist and track number.
      if (typeof ref.albumId === 'string' && videos.length === 1) {
        const album = await bridge<BridgeAlbum>(['album', ref.albumId]).catch(() => null)
        if (album) {
          const v = videos[0] as (typeof videos)[number]
          const track = album.tracks.find((t) => t.videoId === v.videoId)
          ref.albumTitle = album.title
          ref.year = album.year
          ref.coverUrl = album.coverUrl ?? ref.coverUrl
          ref.albumArtist = album.artists[0]
          if (track?.trackNumber) videos[0] = { ...v, trackNumber: track.trackNumber }
        }
      }
      const files: DownloadedFile[] = []
      for (let i = 0; i < videos.length; i++) {
        const v = videos[i] as (typeof videos)[number]
        const path = await downloadVideo(
          v.videoId,
          join(destDir, `${String(i + 1).padStart(3, '0')}-${v.videoId}`),
        )
        files.push({
          path,
          hint: {
            title: v.title,
            artistName: v.artists[0],
            albumTitle: (ref.albumTitle as string | undefined) ?? v.album ?? undefined,
            albumArtist: ref.albumArtist as string | undefined,
            trackNumber: v.trackNumber ?? undefined,
            coverUrl: ref.coverUrl as string | undefined,
            releaseDate: ref.year as string | undefined,
          },
        })
        onProgress?.(Math.round(((i + 1) / videos.length) * 100))
      }
      return files
    },

    async browse(q) {
      const text = query(q.artistName, q.title)
      if (q.kind === 'track') {
        const res = await bridge<{ songs: BridgeSong[] }>(['search', text, '--limit', '15'])
        return res.songs
          .filter((s) => VIDEO_ID.test(s.videoId))
          .slice(0, 12)
          .map(songCandidate)
      }
      const res = await bridge<{ albums: BridgeAlbumHit[] }>([
        'search',
        text,
        '--kind',
        'albums',
        '--limit',
        '10',
      ])
      return res.albums
        .filter((a) => BROWSE_ID.test(a.browseId))
        .map((a) => ({
          source: 'youtube' as const,
          tier: 'standard' as const,
          label: `YouTube Music album: ${a.artists.join(', ')} - ${a.title}`,
          ref: { browseId: a.browseId },
          detail: { artistName: a.artists.join(', '), title: a.title },
        }))
    },

    async fromLink(url, kind) {
      let u: URL
      try {
        u = new URL(url)
      } catch {
        return null
      }
      const host = u.hostname.replace(/^(www|m|music)\./, '')
      if (host !== 'youtube.com' && host !== 'youtu.be') return null
      const browse = u.pathname.match(/^\/browse\/([A-Za-z0-9_-]+)$/)?.[1]
      if (browse) {
        if (!BROWSE_ID.test(browse)) throw new Error('Not a YouTube Music album link')
        if (kind === 'track') throw new Error('That is an album link; this download is a song')
        const album = await bridge<BridgeAlbum>(['album', browse])
        const playable = album.tracks.filter((t) => t.videoId)
        if (playable.length === 0) throw new Error('That album has no playable tracks')
        return {
          source: 'youtube',
          tier: 'standard',
          label: `YouTube Music album: ${album.artists.join(', ')} - ${album.title}`,
          ref: albumRef(album, playable),
          detail: {
            artistName: album.artists.join(', '),
            title: album.title,
            fileCount: playable.length,
          },
        }
      }
      const id =
        host === 'youtu.be'
          ? u.pathname.slice(1)
          : (u.searchParams.get('v') ?? u.pathname.match(/^\/shorts\/([^/]+)$/)?.[1] ?? '')
      if (!VIDEO_ID.test(id)) throw new Error('Could not find a video in that YouTube link')
      if (kind === 'album') throw new Error('That is a single video; this download is an album')
      return {
        source: 'youtube',
        tier: 'standard',
        label: `YouTube video ${id}`,
        ref: { videos: [{ videoId: id, title: '', artists: [] }] },
      }
    },

    async testConnection() {
      try {
        const version = await new Promise<string>((resolve, reject) =>
          execFile(YTDLP, ['--version'], { timeout: VERSION_TIMEOUT_MS }, (err, out) =>
            err ? reject(err) : resolve(out.trim()),
          ),
        )
        await bridge(['search', 'test', '--limit', '1'])
        return { success: true, message: `yt-dlp ${version}; YouTube Music search OK` }
      } catch (err) {
        return { success: false, message: errMsg(err) }
      }
    },
  }
}
