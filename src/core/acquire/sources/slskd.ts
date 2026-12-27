import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { releaseTitleVariants, stripEdition, titleVariants } from '@/core/catalog/album-title'
import { albumTrackMatches, foldAccents, searchTitle, titleMatches } from '@/core/catalog/match'
import { stripFeaturing } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import { type QualityTier, tierOf, tierRank } from '../quality'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from '../types'

// Soulseek through slskd's REST API. Searches are peer-to-peer and slow to
// settle (results trickle in for ~15 s), files are whatever peers share --
// so every candidate is checked against the wanted song (title, length
// within 3 s, real audio extension) and quality is read from the file's own
// reported format/bitrate/bit depth. slskd saves finished files to
// <downloadsDir>/<remote parent folder>/<file>; DJ Llama mounts that folder
// at the same path slskd sees it.

const AUDIO_EXT = new Set(['mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'alac', 'wav'])
const SEARCH_TIMEOUT_MS = 20_000
const POLL_MS = 2_000
const DOWNLOAD_STALL_MS = 5 * 60_000
const DOWNLOAD_MAX_MS = 30 * 60_000
const DURATION_TOLERANCE_S = 3
// Kept per quality tier, not overall: a popular song has dozens of FLACs, and
// a plain "top 8 by quality" dropped every 320 before the quality slider
// (which may prefer High) ever saw one -- confirmed in testing 2026-12-01.
const MAX_PER_TIER = 3

type SlskFile = {
  filename: string
  size: number
  bitRate?: number
  bitDepth?: number
  length?: number // seconds
  extension?: string
  isLocked?: boolean
}
type SlskResponse = {
  username: string
  hasFreeUploadSlot: boolean
  uploadSpeed: number
  queueLength: number
  files: SlskFile[]
}
type Transfer = {
  filename: string
  state: string
  percentComplete?: number
  bytesTransferred?: number
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function perTierLimit() {
  const seen = new Map<string, number>()
  return (c: { tier: string }) => {
    const n = (seen.get(c.tier) ?? 0) + 1
    seen.set(c.tier, n)
    return n <= MAX_PER_TIER
  }
}

/** Remote paths use backslashes: "@@abc\\Music\\Artist\\Album\\01 - Song.flac". */
export function remoteParts(filename: string): { dir: string; base: string } {
  const parts = filename.split(/[\\/]/)
  const base = parts.pop() ?? filename
  return { dir: parts.pop() ?? '', base }
}

function extOf(file: SlskFile): string {
  return (file.extension || remoteParts(file.filename).base.split('.').pop() || '').toLowerCase()
}

export function fileTier(file: SlskFile): QualityTier | null {
  const ext = extOf(file)
  if (!AUDIO_EXT.has(ext)) return null
  const codec = ext === 'm4a' ? 'aac' : ext === 'ogg' ? 'vorbis' : ext
  return tierOf({ codec, bitrateKbps: file.bitRate, bitDepth: file.bitDepth })
}

/** "03 - Artist - Song Title (feat. X).flac" -> "Song Title (feat. X)" */
export function titleFromFilename(base: string, artistName: string): string {
  let t = base.replace(/\.[^.]+$/, '')
  t = t.replace(/^\s*(\d{1,3}|[a-d]\d{1,2})[\s.\-_)]+/i, '') // track number
  const artistPrefix = new RegExp(
    `^${artistName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*-\\s*`,
    'i',
  )
  t = t.replace(artistPrefix, '')
  return t.replace(/_/g, ' ').trim()
}

function peerScore(r: SlskResponse): number {
  // Free slot first, then speed, then short queue.
  return (r.hasFreeUploadSlot ? 1e12 : 0) + r.uploadSpeed - r.queueLength * 1e6
}

export function trackCandidates(responses: SlskResponse[], wanted: Wanted): SourceCandidate[] {
  const found: Array<SourceCandidate & { score: number }> = []
  for (const r of responses) {
    for (const file of r.files) {
      if (file.isLocked) continue
      const tier = fileTier(file)
      if (!tier) continue
      const { base: fname } = remoteParts(file.filename)
      if (!titleMatches(titleFromFilename(fname, wanted.artistName), wanted.title)) continue
      if (
        wanted.durationMs &&
        file.length &&
        Math.abs(file.length - wanted.durationMs / 1000) > DURATION_TOLERANCE_S
      ) {
        continue
      }
      found.push({
        source: 'soulseek',
        tier,
        label: `Soulseek ${r.username}: ${fname}`,
        ref: { username: r.username, files: [{ filename: file.filename, size: file.size }] },
        score: peerScore(r),
      })
    }
  }
  return found
    .sort((a, b) => tierRank(b.tier) - tierRank(a.tier) || b.score - a.score)
    .filter(perTierLimit())
    .map(({ score: _score, ...c }) => c)
}

const FILLER = new Set(['the', 'a', 'an', 'of', 'and', 'at', 'in', 'on', 'usa'])
const tokens = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2019]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !FILLER.has(t))

/**
 * For an album no catalog lists, the folder path is the only evidence: it
 * must name the artist and most of the title, and every number in the title
 * (a live recording's date) exactly.
 */
export function folderMatchesAlbum(path: string, artistName: string, title: string): boolean {
  const have = new Set(tokens(path))
  const artist = tokens(artistName)
  if (artist.filter((t) => have.has(t)).length < Math.ceil(artist.length / 2)) return false
  // Every number in the full title (a live recording's date) must be there,
  // whichever form of the title matches the rest.
  const numbersOk = tokens(title)
    .filter((t) => /^\d+$/.test(t))
    .every(
      (n) => have.has(n) || have.has(String(Number(n))) || (n.length === 4 && have.has(n.slice(2))),
    )
  if (!numbersOk) return false
  return titleVariants(title).some((variant) => {
    const want = tokens(variant)
    return want.length > 0 && want.filter((t) => have.has(t)).length / want.length >= 0.75
  })
}

/** Folders of one album, from one peer. */
const MAX_UNCATALOGUED_FILES = 60

export function albumCandidates(responses: SlskResponse[], wanted: Wanted): SourceCandidate[] {
  const expected = wanted.tracks ?? []
  const found: Array<SourceCandidate & { score: number }> = []
  for (const r of responses) {
    const byDir = new Map<string, SlskFile[]>()
    for (const file of r.files) {
      if (file.isLocked || !fileTier(file)) continue
      const dir = file.filename.slice(
        0,
        file.filename.length - remoteParts(file.filename).base.length,
      )
      byDir.set(dir, [...(byDir.get(dir) ?? []), file])
    }
    for (const [dir, files] of byDir) {
      const titles = files.map((fl) =>
        titleFromFilename(remoteParts(fl.filename).base, wanted.artistName),
      )
      if (
        wanted.uncatalogued &&
        (files.length > MAX_UNCATALOGUED_FILES ||
          !folderMatchesAlbum(dir, wanted.artistName, wanted.title))
      ) {
        continue
      }
      // Must contain the song that triggered the album fetch...
      if (
        wanted.wantedTrackTitle &&
        !titles.some((t) => albumTrackMatches(t, wanted.wantedTrackTitle as string, wanted.title))
      ) {
        continue
      }
      // ...and look like the same album: at least 80% of the expected tracklist present.
      if (expected.length > 0) {
        const hits = expected.filter((e) =>
          titles.some((t) => albumTrackMatches(t, e.title, wanted.title)),
        ).length
        if (hits / expected.length < 0.8) continue
        // A box set / super deluxe folder is a different release, even if it
        // contains the album (confirmed: a 51-file Appetite Super Deluxe
        // outranked the plain 12-track album).
        if (files.length > expected.length * 1.5 + 2) continue
      }
      // An album's quality is its worst file.
      const tiers = files.map((fl) => fileTier(fl) as QualityTier)
      const tier = tiers.reduce((lo, t) => (tierRank(t) < tierRank(lo) ? t : lo))
      found.push({
        source: 'soulseek',
        tier,
        label: `Soulseek ${r.username}: ${remoteParts(dir.replace(/[\\/]$/, '')).base} (${files.length} files)`,
        ref: {
          username: r.username,
          files: files.map((fl) => ({ filename: fl.filename, size: fl.size })),
        },
        score: peerScore(r),
      })
    }
  }
  return found
    .sort((a, b) => tierRank(b.tier) - tierRank(a.tier) || b.score - a.score)
    .filter(perTierLimit())
    .map(({ score: _score, ...c }) => c)
}

const BROWSE_LIMIT = 25

/** A few distinctive words of an album title, to narrow a Soulseek search. */
function albumWords(title: string): string {
  return foldAccents(searchTitle(title))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !FILLER.has(w.toLowerCase()))
    .slice(0, 3)
    .join(' ')
}

/** Manual search: every audio file (songs) or folder (albums), best quality and peer first. */
export function browseCandidates(
  responses: SlskResponse[],
  kind: 'track' | 'album',
): SourceCandidate[] {
  const found: Array<SourceCandidate & { score: number }> = []
  for (const r of responses) {
    const audio = r.files.filter((f) => !f.isLocked && fileTier(f))
    if (kind === 'track') {
      for (const file of audio) {
        const { base } = remoteParts(file.filename)
        found.push({
          source: 'soulseek',
          tier: fileTier(file) as QualityTier,
          label: `Soulseek ${r.username}: ${base}`,
          ref: { username: r.username, files: [{ filename: file.filename, size: file.size }] },
          detail: {
            title: base,
            albumTitle: remoteParts(file.filename).dir,
            durationMs: file.length ? file.length * 1000 : undefined,
            sizeBytes: file.size,
          },
          score: peerScore(r),
        })
      }
      continue
    }
    const byDir = new Map<string, SlskFile[]>()
    for (const f of audio) {
      const dir = f.filename.slice(0, Math.max(0, f.filename.search(/[\\/][^\\/]*$/)))
      byDir.set(dir, [...(byDir.get(dir) ?? []), f])
    }
    for (const [dir, files] of byDir) {
      const tier = files
        .map((f) => fileTier(f) as QualityTier)
        .reduce((lo, t) => (tierRank(t) < tierRank(lo) ? t : lo))
      const name = remoteParts(`${dir}\\x`).dir
      found.push({
        source: 'soulseek',
        tier,
        label: `Soulseek ${r.username}: ${name} (${files.length} files)`,
        ref: {
          username: r.username,
          files: files.map((fl) => ({ filename: fl.filename, size: fl.size })),
        },
        detail: {
          title: name,
          fileCount: files.length,
          sizeBytes: files.reduce((n, f) => n + f.size, 0),
        },
        score: peerScore(r),
      })
    }
  }
  return found
    .sort((a, b) => b.score - a.score || tierRank(b.tier) - tierRank(a.tier))
    .slice(0, BROWSE_LIMIT)
    .map(({ score: _score, ...c }) => c)
}

export function createSlskdSource(opts: {
  baseUrl: string
  apiKey?: string
  /** Where slskd's "complete" folder is mounted inside DJ Llama. */
  downloadsDir: string
  fetchImpl?: typeof fetch
}): AcquireSource {
  const f = opts.fetchImpl ?? fetch
  const base = opts.baseUrl.replace(/\/+$/, '')

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await f(`${base}/api/v0${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(opts.apiKey ? { 'X-API-Key': opts.apiKey } : {}),
        ...(init?.headers ?? {}),
      },
    })
    if (!res.ok) throw new Error(`slskd ${path}: HTTP ${res.status}`)
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  async function runSearch(searchText: string): Promise<SlskResponse[]> {
    const id = crypto.randomUUID()
    await api('/searches', {
      method: 'POST',
      body: JSON.stringify({
        id,
        searchText,
        searchTimeout: SEARCH_TIMEOUT_MS,
        filterResponses: true,
        minimumResponseFileCount: 1,
        responseLimit: 200,
        fileLimit: 5000,
      }),
    })
    const deadline = Date.now() + SEARCH_TIMEOUT_MS + 10_000
    let state = ''
    while (Date.now() < deadline) {
      await sleep(POLL_MS)
      const s = await api<{ isComplete?: boolean; state?: string }>(`/searches/${id}`)
      state = s?.state ?? state
      if (s?.isComplete || s?.state?.startsWith('Completed')) break
    }
    const responses = await api<SlskResponse[]>(`/searches/${id}/responses`)
    await api(`/searches/${id}`, { method: 'DELETE' }).catch(() => {})
    // slskd reports a throttled/failed search as "Completed, Errored" with no
    // responses (seen under heavy search load). That
    // is a search failure to retry, not "nobody has this song". "TimedOut" is
    // NOT a failure: it's how a search that simply found nothing ends (seen
    // on obscure tracks), so it must not trip the source's circuit breaker.
    if ((responses ?? []).length === 0 && /Errored/i.test(state)) {
      throw new Error(`Soulseek search failed (${state.replace('Completed, ', '')})`)
    }
    return responses ?? []
  }

  function queryText(artistName: string, title: string): string {
    // Soulseek matches on whole words; punctuation, feat. credits and
    // "(From ...)" tags only hurt.
    return [foldAccents(stripFeaturing(artistName)), searchTitle(title)]
      .join(' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  async function waitForTransfers(
    username: string,
    filenames: string[],
    onProgress?: (percent: number) => void,
  ): Promise<void> {
    const started = Date.now()
    let lastProgressAt = Date.now()
    let lastBytes = -1
    const wanted = new Set(filenames)
    for (;;) {
      await sleep(POLL_MS)
      const res = await api<{ directories?: Array<{ files?: Transfer[] }> }>(
        `/transfers/downloads/${encodeURIComponent(username)}`,
      )
      const transfers = (res?.directories ?? [])
        .flatMap((d) => d.files ?? [])
        .filter((t) => wanted.has(t.filename))
      const failed = transfers.find((t) =>
        /Completed, (Errored|Rejected|TimedOut|Cancelled)/.test(t.state),
      )
      if (failed)
        throw new Error(
          `Soulseek transfer ${failed.state.replace('Completed, ', '').toLowerCase()}`,
        )
      const done = transfers.filter((t) => t.state === 'Completed, Succeeded').length
      const bytes = transfers.reduce((n, t) => n + (t.bytesTransferred ?? 0), 0)
      const pct =
        transfers.reduce((n, t) => n + (t.percentComplete ?? 0), 0) / Math.max(1, wanted.size)
      onProgress?.(Math.min(99, Math.round(pct)))
      if (done === wanted.size) return
      if (bytes !== lastBytes) {
        lastBytes = bytes
        lastProgressAt = Date.now()
      }
      if (Date.now() - lastProgressAt > DOWNLOAD_STALL_MS)
        throw new Error('Soulseek transfer stalled')
      if (Date.now() - started > DOWNLOAD_MAX_MS) throw new Error('Soulseek transfer timed out')
    }
  }

  return {
    id: 'soulseek',

    async deliverable() {
      return ['standard', 'high', 'lossless', 'hires']
    },

    async search(wanted) {
      if (wanted.kind === 'track') {
        const responses = await runSearch(queryText(wanted.artistName, wanted.title))
        const found = trackCandidates(responses, wanted)
        // Credited to someone else (a soundtrack under its composer): search
        // by title and album, and keep files in a folder named for the album.
        if (found.length > 0 || !wanted.albumTitle || !wanted.durationMs) return found
        const album = albumWords(wanted.albumTitle)
        if (!album) return found
        const byAlbum = await runSearch(
          `${searchTitle(wanted.title)} ${album}`.replace(/[^\p{L}\p{N}\s]/gu, ' '),
        )
        return trackCandidates(byAlbum, wanted).filter((c) =>
          folderMatchesAlbum(
            remoteParts((c.ref.files as Array<{ filename: string }>)[0]?.filename ?? '').dir,
            '',
            wanted.albumTitle as string,
          ),
        )
      }
      // The album's own words, then its main title ("Gimme Some Truth" for
      // "Gimme Some Truth: The Ultimate Mixes (Deluxe Edition)"): folder
      // names rarely carry subtitles or editions, and every searched word
      // must appear in the path.
      const queries = [
        ...new Set(
          releaseTitleVariants(wanted.title).map((v) =>
            queryText(wanted.artistName, stripEdition(v)),
          ),
        ),
      ]
      for (const q of queries) {
        const found = albumCandidates(await runSearch(q), wanted)
        if (found.length > 0) return found
      }
      return []
    },

    async browse(q) {
      return browseCandidates(await runSearch(queryText(q.artistName, q.title)), q.kind)
    },

    async download(candidate, _destDir, onProgress) {
      const username = candidate.ref.username as string
      const files = candidate.ref.files as Array<{ filename: string; size: number }>
      await api(`/transfers/downloads/${encodeURIComponent(username)}`, {
        method: 'POST',
        body: JSON.stringify(files),
      })
      await waitForTransfers(
        username,
        files.map((fl) => fl.filename),
        onProgress,
      )
      const out: DownloadedFile[] = []
      for (const fl of files) {
        const { dir, base: fname } = remoteParts(fl.filename)
        const path = join(opts.downloadsDir, dir, fname)
        // slskd appends a suffix on name collisions; fall back to a lookup if needed.
        await stat(path).catch(() => {
          throw new Error(`Soulseek file not found where expected: ${basename(path)}`)
        })
        out.push({ path })
      }
      onProgress?.(100)
      return out
    },

    async testConnection() {
      try {
        const app = await api<{ server?: { state?: string }; version?: { current?: string } }>(
          '/application',
        )
        const state = app?.server?.state ?? 'unknown'
        return {
          success: /\bConnected\b/i.test(state),
          message: `slskd ${app?.version?.current ?? ''} -- Soulseek ${state}`.trim(),
        }
      } catch (err) {
        return { success: false, message: errMsg(err) }
      }
    },
  }
}
