import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { releaseTitleVariants } from '@/core/catalog/album-title'
import { titleMatches } from '@/core/catalog/match'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import type { QualityTier } from '../quality'
import { albumTitleKey } from '../request-album'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from '../types'
import { titleFromFilename } from './slskd'

// Usenet: Prowlarr searches the Usenet indexers, SABnzbd
// downloads and unpacks. A release name says the format ("WEB-FLAC",
// "320kbps", "24BIT"); the importer checks the real files afterwards
// anyway. Downloads go in their own SABnzbd category so nothing else
// watching "music" tries to import them too. A single song is found
// through its album: the whole release downloads, and only that song is kept.

const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wav|alac)$/i
const POLL_MS = 5_000
const STALL_MS = 20 * 60_000
const MAX_MS = 3 * 60 * 60_000
const MAX_PER_TIER = 3

type ProwlarrRelease = {
  guid: string
  title: string
  size?: number
  protocol?: string
  indexer?: string
  indexerId?: number
  downloadUrl?: string
  publishDate?: string
}

/** Format from a release name; null when it doesn't say. */
export function releaseTier(title: string): QualityTier | null {
  const t = title.toLowerCase()
  if (/24[\s._-]?bit|\b24[-_](44|48|88|96|192)\b|hi[-\s]?res/.test(t)) return 'hires'
  if (/\bflac\b|lossless|\balac\b/.test(t)) return 'lossless'
  if (/\b(320|v0|256)\b|320kbps/.test(t)) return 'high'
  if (/\b(128|192|160)\b|\bmp3\b/.test(t)) return 'standard'
  return null
}

// "Drake-Views-24-44-WEB-FLAC-2016-OBZEN" -> "drake views 24 44 web flac 2016 obzen"
const words = (s: string) => normalize(s.replace(/[._\-[\]()]+/g, ' '))

/**
 * The release is this album: the name starts with the artist (so "Slim
 * Drake Derulo" isn't Drake) and contains the album title, and it isn't a
 * live/karaoke/instrumental take of it.
 */
export function releaseMatches(title: string, wanted: Pick<Wanted, 'artistName' | 'title'>) {
  // Release names rarely carry a subtitle or edition: "Gimme Some Truth: The
  // Ultimate Mixes (Deluxe Edition)" is posted as "John Lennon-Gimme Some
  // Truth-Remastered-2CD-FLAC-2020".
  return releaseTitleVariants(wanted.title).some((variant) =>
    releaseMatchesTitle(title, wanted.artistName, variant),
  )
}

function releaseMatchesTitle(title: string, artistName: string, albumTitle: string) {
  const t = words(title)
  const artist = words(artistName)
  const album = words(albumTitleKey(albumTitle))
  if (!artist || !album) return false
  if (!(t === artist || t.startsWith(`${artist} `))) return false
  // The album title comes right after the artist (a year may sit between:
  // "Drake - 2016 - Views"). Merely containing it isn't enough -- for a
  // self-titled album ("Sean Kingston") every release by the artist would match.
  const rest = t
    .slice(artist.length)
    .trim()
    .replace(/^(19|20)\d{2}\s+/, '')
  if (!(rest === album || rest.startsWith(`${album} `))) return false
  const extra = /\b(live|karaoke|instrumental|acapella|remix(es)?|tribute)\b/
  return !extra.test(t) || extra.test(album)
}

export function usenetCandidates(releases: ProwlarrRelease[], wanted: Wanted): SourceCandidate[] {
  const tracks = wanted.tracks?.length ?? 10
  const year = wanted.year
  const fits = releases.filter((r) => {
    if (r.protocol && r.protocol !== 'usenet') return false
    if (!r.downloadUrl || !releaseMatches(r.title, wanted)) return false
    // Box sets and discographies dwarf one album; tiny posts are samples.
    if (r.size && (r.size > tracks * 180e6 || r.size < tracks * 1.5e6)) return false
    return true
  })
  const perTier = new Map<QualityTier, number>()
  const out: SourceCandidate[] = []
  // A deluxe/expanded edition brings bonus tracks the plain album request
  // didn't ask for; vinyl rips differ in length and level from the master.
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
  for (const r of ordered) {
    // An unlabelled release is usually an MP3 rip; the importer measures it.
    const tier = releaseTier(r.title) ?? 'high'
    const n = perTier.get(tier) ?? 0
    if (n >= MAX_PER_TIER) continue
    perTier.set(tier, n + 1)
    out.push({
      source: 'usenet',
      tier,
      label: `Usenet ${r.indexer ?? ''}: ${r.title}`.replace(/\s+/g, ' '),
      ref: { guid: r.guid, title: r.title, downloadUrl: r.downloadUrl, size: r.size },
    })
  }
  return out
}

/** The one file in a release that is this song (by its file name), or none. */
export function pickSong(files: string[], title: string, artistName: string): string[] {
  const hit = files.find((f) => {
    // Scene names: "03-kanye_west-stronger.flac", "03 - Kanye West - Stronger.flac".
    const name = basename(f).replace(/_/g, ' ')
    const plain = titleFromFilename(name, artistName)
    const lastPart =
      name
        .replace(/\.[^.]+$/, '')
        .split(/\s*-\s*/)
        .pop() ?? ''
    return titleMatches(plain, title) || titleMatches(lastPart, title)
  })
  return hit ? [hit] : []
}

async function audioFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await audioFiles(p)))
    else if (AUDIO.test(e.name) && !/sample/i.test(e.name)) out.push(p)
  }
  return out.sort()
}

export function createUsenetSource(opts: {
  prowlarrUrl: string
  prowlarrApiKey: string
  sabnzbdUrl: string
  sabnzbdApiKey: string
  category: string
  /** SABnzbd's completed folder as DJ Llama sees it, when the paths differ. */
  downloadsPath?: string
}): AcquireSource {
  const prowlarr = opts.prowlarrUrl.replace(/\/+$/, '')
  const sab = opts.sabnzbdUrl.replace(/\/+$/, '')

  async function prowlarrGet<T>(path: string): Promise<T> {
    const res = await fetch(`${prowlarr}${path}`, {
      headers: { 'X-Api-Key': opts.prowlarrApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(90_000),
    })
    // Prowlarr answers a hostname that isn't in its Allowed Hosts with a bare 400.
    if (res.status === 400 && (res.headers.get('content-type') ?? '').includes('html')) {
      throw new Error(
        "Prowlarr rejected the address -- use the server's IP, or add this hostname to Prowlarr's Allowed Hosts",
      )
    }
    if (!res.ok) throw new Error(`Prowlarr HTTP ${res.status}`)
    return (await res.json()) as T
  }

  async function sabApi<T>(params: Record<string, string>): Promise<T> {
    const q = new URLSearchParams({ ...params, output: 'json', apikey: opts.sabnzbdApiKey })
    const res = await fetch(`${sab}/api?${q}`, { signal: AbortSignal.timeout(30_000) })
    if (res.status === 403 && (await res.clone().text()).includes('Hostname verification')) {
      throw new Error(
        "SABnzbd rejected the hostname -- use the server's IP, or add it to SABnzbd's host_whitelist",
      )
    }
    if (!res.ok) throw new Error(`SABnzbd HTTP ${res.status}`)
    const body = (await res.json()) as T & { error?: string; status?: boolean }
    if (body.error) throw new Error(`SABnzbd: ${body.error}`)
    return body
  }

  async function searchReleases(artistName: string, title: string): Promise<ProwlarrRelease[]> {
    const query = `${artistName} ${albumTitleKey(title)}`
    const params = new URLSearchParams({ query, type: 'search', limit: '100' })
    params.append('categories', '3000')
    return prowlarrGet<ProwlarrRelease[]>(`/api/v1/search?${params}`)
  }

  let sabCompleteDir: string | null = null
  /** Map SABnzbd's path for a finished job to DJ Llama's. */
  async function localPath(storage: string): Promise<string> {
    if (existsSync(storage)) return storage
    if (!opts.downloadsPath) return storage
    if (sabCompleteDir == null) {
      const cfg = await sabApi<{ config?: { misc?: { complete_dir?: string } } }>({
        mode: 'get_config',
        section: 'misc',
      }).catch(() => null)
      sabCompleteDir = cfg?.config?.misc?.complete_dir ?? ''
    }
    const rel =
      sabCompleteDir && storage.startsWith(sabCompleteDir)
        ? relative(sabCompleteDir, storage)
        : basename(storage)
    return join(opts.downloadsPath, rel)
  }

  async function removeJob(nzoId: string, where: 'queue' | 'history') {
    await sabApi({ mode: where, name: 'delete', value: nzoId, del_files: '1' }).catch(() => {})
  }

  return {
    id: 'usenet',

    async deliverable() {
      return ['standard', 'high', 'lossless', 'hires']
    },

    async search(wanted) {
      if (wanted.kind !== 'album') {
        // A song: its album's release, keeping only that song. Two at most --
        // each is a whole album to download for one track.
        if (!wanted.albumTitle) return []
        const album: Wanted = {
          ...wanted,
          kind: 'album',
          title: wanted.albumTitle,
          tracks: undefined,
          isrc: undefined,
        }
        return usenetCandidates(await searchReleases(album.artistName, album.title), album)
          .slice(0, 2)
          .map((c) => ({
            ...c,
            label: `${c.label} (for “${wanted.title}”)`,
            ref: { ...c.ref, wantedTrack: wanted.title, artistName: wanted.artistName },
          }))
      }
      for (const variant of releaseTitleVariants(wanted.title)) {
        const found = usenetCandidates(await searchReleases(wanted.artistName, variant), wanted)
        if (found.length > 0) return found
      }
      return []
    },

    async browse(q) {
      const releases = (await searchReleases(q.artistName, q.title))
        .filter((r) => (!r.protocol || r.protocol === 'usenet') && r.downloadUrl)
        .sort((a, b) => (b.publishDate ?? '').localeCompare(a.publishDate ?? ''))
        .slice(0, 25)
      return releases.map((r) => ({
        source: 'usenet' as const,
        tier: releaseTier(r.title) ?? 'high',
        label: `Usenet ${r.indexer ?? ''}: ${r.title}`.replace(/\s+/g, ' '),
        ref: {
          guid: r.guid,
          title: r.title,
          downloadUrl: r.downloadUrl,
          size: r.size,
          ...(q.kind === 'track'
            ? { wantedTrack: q.wantedTrack ?? q.title, artistName: q.artistName }
            : {}),
        },
        detail: { title: r.title, sizeBytes: r.size },
      }))
    },

    async download(candidate: SourceCandidate, destDir, onProgress) {
      const ref = candidate.ref as { downloadUrl: string; title: string }
      const added = await sabApi<{ nzo_ids?: string[] }>({
        mode: 'addurl',
        name: ref.downloadUrl,
        nzbname: ref.title,
        cat: opts.category,
      })
      const nzoId = added.nzo_ids?.[0]
      if (!nzoId) throw new Error('SABnzbd did not accept the NZB')

      const started = Date.now()
      let lastPct = -1
      let lastChange = Date.now()
      try {
        for (;;) {
          await new Promise((r) => setTimeout(r, POLL_MS))
          const q = await sabApi<{
            queue: { slots: Array<{ percentage: string; status: string }> }
          }>({ mode: 'queue', nzo_ids: nzoId })
          const slot = q.queue.slots[0]
          if (slot) {
            const pct = Number.parseInt(slot.percentage, 10) || 0
            if (pct !== lastPct) {
              lastPct = pct
              lastChange = Date.now()
              onProgress?.(Math.min(95, pct))
            }
            if (Date.now() - lastChange > STALL_MS) throw new Error('Usenet download stalled')
            if (Date.now() - started > MAX_MS) throw new Error('Usenet download took too long')
            continue
          }
          const h = await sabApi<{
            history: {
              slots: Array<{ status: string; storage?: string; fail_message?: string }>
            }
          }>({ mode: 'history', nzo_ids: nzoId })
          const done = h.history.slots[0]
          if (!done) continue
          if (['Completed'].includes(done.status)) {
            if (!done.storage) throw new Error('SABnzbd finished without a folder')
            const folder = await localPath(done.storage)
            let found = await audioFiles(folder)
            if (found.length === 0) throw new Error('Release had no audio files')
            if (typeof candidate.ref.wantedTrack === 'string') {
              const want = candidate.ref.wantedTrack
              const artist = String(candidate.ref.artistName ?? '')
              found = pickSong(found, want, artist)
              if (found.length === 0) {
                await removeJob(nzoId, 'history')
                await rm(folder, { recursive: true, force: true }).catch(() => {})
                throw new Error(`“${want}” is not in that release`)
              }
            }
            // Move into the scratch folder (same disk: a rename), then let
            // SABnzbd forget the job and its leftovers.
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
            await removeJob(nzoId, 'history')
            await rm(folder, { recursive: true, force: true }).catch(() => {})
            onProgress?.(100)
            return files
          }
          if (['Failed'].includes(done.status)) {
            throw new Error(`Usenet download failed: ${done.fail_message || 'unknown reason'}`)
          }
          // Verifying / Repairing / Extracting / Moving: keep waiting.
          if (Date.now() - started > MAX_MS) throw new Error('Usenet download took too long')
        }
      } catch (err) {
        await removeJob(nzoId, 'queue')
        await removeJob(nzoId, 'history')
        throw err
      }
    },

    async testConnection() {
      try {
        const indexers =
          await prowlarrGet<Array<{ protocol: string; enable: boolean }>>('/api/v1/indexer')
        const usenet = indexers.filter((i) => i.protocol === 'usenet' && i.enable).length
        const v = await sabApi<{ version: string }>({ mode: 'version' })
        if (usenet === 0) {
          return { success: false, message: 'Prowlarr has no Usenet indexers enabled' }
        }
        return {
          success: true,
          message: `${usenet} Usenet indexer${usenet === 1 ? '' : 's'}; SABnzbd ${v.version}`,
        }
      } catch (err) {
        return { success: false, message: errMsg(err) }
      }
    },
  }
}
