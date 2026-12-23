import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { releaseTitleVariants } from '@/core/catalog/album-title'
import { errMsg } from '@/core/validation'
import type { QualityTier } from '../quality'
import { albumTitleKey } from '../request-album'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from '../types'
import { pickSong, releaseMatches, releaseTier } from './usenet'

// Torrents: Prowlarr searches the torrent indexers, qBittorrent downloads.
// A release name says the format; the importer checks the real files
// afterwards. Finished files land under DJ Llama's downloads mount, in a
// category of their own. A single song is found through its album: the
// whole release downloads, and only that song is kept.

const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wav|alac)$/i
const POLL_MS = 5_000
const STALL_MS = 20 * 60_000
const MAX_MS = 3 * 60 * 60_000
const MAX_PER_TIER = 3
const DONE = new Set([
  'uploading',
  'stalledUP',
  'pausedUP',
  'queuedUP',
  'stoppedUP',
  'forcedUP',
])

type ProwlarrRelease = {
  guid: string
  title: string
  size?: number
  protocol?: string
  indexer?: string
  downloadUrl?: string
  magnetUrl?: string
  infoHash?: string
  publishDate?: string
}

type QbitTorrent = {
  hash: string
  name: string
  progress: number
  state: string
  content_path?: string
  save_path?: string
  added_on?: number
}

export function infoHashOf(release: Pick<ProwlarrRelease, 'infoHash' | 'magnetUrl'>): string | null {
  const raw = release.infoHash?.toLowerCase()
  if (raw && /^[a-f0-9]{40}$/.test(raw)) return raw
  const hex = release.magnetUrl?.match(/btih:([a-f0-9]{40})/i)?.[1]?.toLowerCase()
  return hex ?? null
}

/** Torrent releases that are this album, best first. */
export function torrentCandidates(releases: ProwlarrRelease[], wanted: Wanted): SourceCandidate[] {
  const tracks = wanted.tracks?.length ?? 10
  const year = wanted.year
  const fits = releases.filter((r) => {
    if (r.protocol && r.protocol !== 'torrent') return false
    if (!r.magnetUrl && !r.downloadUrl) return false
    if (!releaseMatches(r.title, wanted)) return false
    if (r.size && (r.size > tracks * 180e6 || r.size < tracks * 1.5e6)) return false
    return true
  })
  const perTier = new Map<QualityTier, number>()
  const wantsEdition = /deluxe|expanded|edition/i.test(wanted.title)
  const penalty = (t: string) =>
    (!wantsEdition && /deluxe|expanded|edition|anniversary/i.test(t) ? 2 : 0) +
    (/vinyl|\blp\b/i.test(t) ? 1 : 0)
  const ordered = [...fits].sort(
    (a, b) =>
      penalty(a.title) - penalty(b.title) ||
      Number(!!year && b.title.includes(year)) - Number(!!year && a.title.includes(year)) ||
      (b.publishDate ?? '').localeCompare(a.publishDate ?? ''),
  )
  const out: SourceCandidate[] = []
  for (const r of ordered) {
    const tier = releaseTier(r.title) ?? 'high'
    const n = perTier.get(tier) ?? 0
    if (n >= MAX_PER_TIER) continue
    perTier.set(tier, n + 1)
    out.push({
      source: 'torrent',
      tier,
      label: `Torrent ${r.indexer ?? ''}: ${r.title}`.replace(/\s+/g, ' '),
      ref: {
        guid: r.guid,
        title: r.title,
        downloadUrl: r.magnetUrl || r.downloadUrl,
        infoHash: infoHashOf(r),
        size: r.size,
      },
    })
  }
  return out
}

async function audioFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const info = await stat(dir).catch(() => null)
  if (!info) return out
  if (info.isFile()) return AUDIO.test(dir) && !/sample/i.test(dir) ? [dir] : []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await audioFiles(p)))
    else if (AUDIO.test(e.name) && !/sample/i.test(e.name)) out.push(p)
  }
  return out.sort()
}

export function createTorrentSource(opts: {
  prowlarrUrl: string
  prowlarrApiKey: string
  qbittorrentUrl: string
  qbittorrentUsername?: string
  qbittorrentPassword?: string
  category: string
  /** Folder qBittorrent saves into, as DJ Llama sees it. */
  savePath?: string
  /** qBittorrent's save path when it differs from `savePath`. */
  remoteSavePath?: string
}): AcquireSource {
  const prowlarr = opts.prowlarrUrl.replace(/\/+$/, '')
  const qbit = opts.qbittorrentUrl.replace(/\/+$/, '')
  const savePath = opts.savePath ?? '/downloads/djllama-torrents'
  let cookie = ''

  async function prowlarrGet<T>(path: string): Promise<T> {
    const res = await fetch(`${prowlarr}${path}`, {
      headers: { 'X-Api-Key': opts.prowlarrApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(90_000),
    })
    if (res.status === 400 && (res.headers.get('content-type') ?? '').includes('html')) {
      throw new Error(
        "Prowlarr rejected the address -- use the server's IP, or add this hostname to Prowlarr's Allowed Hosts",
      )
    }
    if (!res.ok) throw new Error(`Prowlarr HTTP ${res.status}`)
    return (await res.json()) as T
  }

  async function qbitCall(path: string, body?: URLSearchParams, retry = true): Promise<string> {
    const headers: Record<string, string> = {}
    if (cookie) headers.Cookie = cookie
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    const res = await fetch(`${qbit}${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(30_000),
    })
    if (res.status === 403 && retry && opts.qbittorrentUsername) {
      await login()
      return qbitCall(path, body, false)
    }
    if (res.status === 403) {
      throw new Error(
        'qBittorrent refused the connection. Add this machine to its subnet whitelist, or set the WebUI username and password.',
      )
    }
    if (!res.ok) throw new Error(`qBittorrent HTTP ${res.status}`)
    return res.text()
  }

  async function login() {
    if (!opts.qbittorrentUsername) return
    const body = new URLSearchParams({
      username: opts.qbittorrentUsername,
      password: opts.qbittorrentPassword ?? '',
    })
    const res = await fetch(`${qbit}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok || text.trim() !== 'Ok.') {
      throw new Error('qBittorrent login failed')
    }
    const raw = res.headers.getSetCookie?.() ?? []
    const sid = raw.map((c) => c.split(';')[0] ?? '').find((c) => c.startsWith('SID='))
    if (sid) cookie = sid
  }

  async function searchReleases(artistName: string, title: string): Promise<ProwlarrRelease[]> {
    const query = `${artistName} ${albumTitleKey(title)}`
    const params = new URLSearchParams({ query, type: 'search', limit: '100' })
    params.append('categories', '3000')
    const releases = await prowlarrGet<ProwlarrRelease[]>(`/api/v1/search?${params}`)
    return releases.filter((r) => !r.protocol || r.protocol === 'torrent')
  }

  function localPath(storage: string): string {
    if (existsSync(storage)) return storage
    const remote = opts.remoteSavePath
    if (remote && (storage === remote || storage.startsWith(`${remote.replace(/\/+$/, '')}/`))) {
      return join(savePath, relative(remote, storage))
    }
    return join(savePath, basename(storage))
  }

  async function removeTorrent(hash: string) {
    await qbitCall(
      '/api/v2/torrents/delete',
      new URLSearchParams({ hashes: hash, deleteFiles: 'true' }),
    ).catch(() => {})
  }

  return {
    id: 'torrent',

    async deliverable() {
      return ['standard', 'high', 'lossless', 'hires']
    },

    async search(wanted) {
      if (wanted.kind !== 'album') {
        if (!wanted.albumTitle) return []
        const album: Wanted = {
          ...wanted,
          kind: 'album',
          title: wanted.albumTitle,
          tracks: undefined,
          isrc: undefined,
        }
        return torrentCandidates(await searchReleases(album.artistName, album.title), album)
          .slice(0, 2)
          .map((c) => ({
            ...c,
            label: `${c.label} (for “${wanted.title}”)`,
            ref: { ...c.ref, wantedTrack: wanted.title, artistName: wanted.artistName },
          }))
      }
      for (const variant of releaseTitleVariants(wanted.title)) {
        const found = torrentCandidates(await searchReleases(wanted.artistName, variant), wanted)
        if (found.length > 0) return found
      }
      return []
    },

    async browse(q) {
      const releases = (await searchReleases(q.artistName, q.title))
        .filter((r) => r.magnetUrl || r.downloadUrl)
        .sort((a, b) => (b.publishDate ?? '').localeCompare(a.publishDate ?? ''))
        .slice(0, 25)
      return releases.map((r) => ({
        source: 'torrent' as const,
        tier: releaseTier(r.title) ?? 'high',
        label: `Torrent ${r.indexer ?? ''}: ${r.title}`.replace(/\s+/g, ' '),
        ref: {
          guid: r.guid,
          title: r.title,
          downloadUrl: r.magnetUrl || r.downloadUrl,
          infoHash: infoHashOf(r),
          ...(q.kind === 'track'
            ? { wantedTrack: q.wantedTrack ?? q.title, artistName: q.artistName }
            : {}),
        },
        detail: { title: r.title, sizeBytes: r.size },
      }))
    },

    async download(candidate, destDir, onProgress) {
      const ref = candidate.ref as { downloadUrl: string; title: string; infoHash?: string | null }
      await qbitCall(
        '/api/v2/torrents/createCategory',
        new URLSearchParams({ category: opts.category, savePath }),
      ).catch(() => {})
      const added = await qbitCall(
        '/api/v2/torrents/add',
        new URLSearchParams({
          urls: ref.downloadUrl,
          category: opts.category,
          savepath: savePath,
          tags: 'djllama',
        }),
      )
      if (added.trim() === 'Fails.') throw new Error('qBittorrent did not accept the torrent')

      const started = Date.now()
      let lastPct = -1
      let lastChange = Date.now()
      let hash = ref.infoHash?.toLowerCase() ?? ''
      try {
        for (;;) {
          await new Promise((r) => setTimeout(r, POLL_MS))
          if (!hash) {
            const recent = JSON.parse(
              await qbitCall(`/api/v2/torrents/info?category=${encodeURIComponent(opts.category)}`),
            ) as QbitTorrent[]
            const mine = recent
              .filter((t) => t.added_on && t.added_on * 1000 >= started - 60_000)
              .sort((a, b) => (b.added_on ?? 0) - (a.added_on ?? 0))[0]
            if (mine) hash = mine.hash.toLowerCase()
          }
          if (!hash) {
            if (Date.now() - started > 60_000) throw new Error('qBittorrent did not list the torrent')
            continue
          }
          const info = JSON.parse(
            await qbitCall(`/api/v2/torrents/info?hashes=${hash}`),
          ) as QbitTorrent[]
          const t = info[0]
          if (!t) {
            if (Date.now() - started > 60_000) throw new Error('qBittorrent dropped the torrent')
            continue
          }
          if (t.state === 'error' || t.state === 'missingFiles') {
            throw new Error(`Torrent download failed (${t.state})`)
          }
          const pct = Math.round((t.progress ?? 0) * 100)
          if (pct !== lastPct) {
            lastPct = pct
            lastChange = Date.now()
            onProgress?.(Math.min(95, pct))
          }
          if (Date.now() - lastChange > STALL_MS) throw new Error('Torrent download stalled')
          if (Date.now() - started > MAX_MS) throw new Error('Torrent download took too long')
          if (!DONE.has(t.state) || (t.progress ?? 0) < 1) continue
          if (!t.content_path) throw new Error('qBittorrent finished without a folder')
          const folder = localPath(t.content_path)
          // The download folder is a network share. The files can show up a
          // moment after qBittorrent reports the torrent finished.
          let found: string[] = []
          for (let attempt = 0; attempt < 6; attempt++) {
            found = await audioFiles(folder)
            if (found.length > 0) break
            await new Promise((r) => setTimeout(r, 2_000))
          }
          if (found.length === 0) throw new Error('Release had no audio files')
          if (typeof candidate.ref.wantedTrack === 'string') {
            const want = candidate.ref.wantedTrack
            const artist = String(candidate.ref.artistName ?? '')
            found = pickSong(found, want, artist)
            if (found.length === 0) {
              await removeTorrent(hash)
              throw new Error(`“${want}” is not in that release`)
            }
          }
          await mkdir(destDir, { recursive: true })
          const files: DownloadedFile[] = []
          for (const [i, f] of found.entries()) {
            const dest = join(destDir, `${String(i + 1).padStart(3, '0')}-${basename(f)}`)
            await rename(f, dest).catch(async (err) => {
              if ((await stat(f).catch(() => null)) == null) throw err
              throw new Error(`could not move ${f}: ${errMsg(err)}`)
            })
            files.push({ path: dest })
          }
          await removeTorrent(hash)
          onProgress?.(100)
          return files
        }
      } catch (err) {
        if (hash) await removeTorrent(hash)
        throw err
      }
    },

    async testConnection() {
      try {
        const indexers = await prowlarrGet<
          Array<{ protocol: string; enable: boolean }>
        >('/api/v1/indexer')
        const torrents = indexers.filter((i) => i.protocol === 'torrent' && i.enable).length
        const version = (await qbitCall('/api/v2/app/version')).trim()
        if (torrents === 0) {
          return { success: false, message: 'Prowlarr has no torrent indexers enabled' }
        }
        return {
          success: true,
          message: `${torrents} torrent indexer${torrents === 1 ? '' : 's'}; qBittorrent ${version}`,
        }
      } catch (err) {
        return { success: false, message: errMsg(err) }
      }
    },
  }
}
