import { AsyncLocalStorage } from 'node:async_hooks'
import PQueue from 'p-queue'
import { TtlCache } from '@/core/cache/ttl-cache'
import { errMsg } from '@/core/validation'
import { VERSION } from '@/version'

const BASE_URL = 'https://musicbrainz.org/ws/2'
const USER_AGENT = `DJLlama/${VERSION} (https://github.com/jbuxxy/dj-llama)`

export type MBReleaseGroup = {
  id: string
  title: string
  type: string
  firstReleaseDate?: string
  /** e.g. ["Compilation"], ["Live"] -- present when this isn't a plain studio release. */
  secondaryTypes?: string[]
}

/** A release group with its editions -- for finding the exact album elsewhere by barcode. */
export type MBReleaseGroupDetail = {
  id: string
  title: string
  primaryType?: string
  secondaryTypes: string[]
  firstReleaseDate?: string
  releases: Array<{
    id: string
    title: string
    barcode?: string
    date?: string
    status?: string
    trackCount: number
  }>
}

type MBTrack = {
  title: string
  position: string
  length?: number
}

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504])
const MAX_RETRIES = 3
const BASE_BACKOFF_MS = 1000
const MAX_RETRY_AFTER_MS = 30_000

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  }
  // HTTP-date form
  const when = Date.parse(header)
  if (Number.isFinite(when)) {
    return Math.min(Math.max(when - Date.now(), 0), MAX_RETRY_AFTER_MS)
  }
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// MusicBrainz is only used for enrichment and for requests and picks made
// before catalog ids.
// Single shared rate gate: MusicBrainz enforces ~1 req/s per consumer; every
// caller funnels through this one queue so concurrent work can't sum past
// the ceiling and trigger 503s. The interval sits slightly above 1000ms for
// a small safety margin.
const sharedQueue = new PQueue({ concurrency: 1, interval: 1150, intervalCap: 1 })

// Priority lanes on that one queue. A person waiting on a click (album
// details, a request dispatch) must not sit behind the lookups background
// work (auto-requesting a playlist's missing songs) has already queued -- at
// ~1 req/s that can mean minutes. Same rate limit overall; interactive
// requests just go to the front of the line.
const INTERACTIVE_PRIORITY = 10
const BACKGROUND_PRIORITY = 0
const interactiveContext = new AsyncLocalStorage<boolean>()

/** Run `fn` with its MusicBrainz calls in the interactive (front-of-queue) lane. */
export function runInteractive<T>(fn: () => T): T {
  return interactiveContext.run(true, fn)
}

function currentPriority(): number {
  return interactiveContext.getStore() ? INTERACTIVE_PRIORITY : BACKGROUND_PRIORITY
}

/** Non-OK MusicBrainz response; `status` lets callers treat 404 as "no such entity". */
class MusicBrainzHttpError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`MusicBrainz HTTP ${status} for ${path}`)
    this.name = 'MusicBrainzHttpError'
  }
}

export function createMusicBrainzClient() {
  const queue = sharedQueue

  async function fetchOnce(path: string): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      return await fetch(`${BASE_URL}${path}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  // Only the network round-trip is queued; the backoff sleep happens between
  // attempts OUTSIDE the rate-limited slot, and each attempt re-enqueues. This
  // stops one retrying request (e.g. during a 503 storm) from holding the single
  // concurrency slot and stalling all other MB traffic for its whole backoff.
  async function request<T>(path: string): Promise<T> {
    // DJ Llama's own artist ids (UUID v5, core/catalog/artist-id.ts) mean
    // nothing to MusicBrainz: answer "not found" without asking.
    if (/[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(path)) {
      throw new MusicBrainzHttpError(404, path)
    }
    let lastErr: unknown
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const res = (await queue.add(() => fetchOnce(path), {
          priority: currentPriority(),
        })) as Response

        if (res.ok) {
          return (await res.json()) as T
        }

        // Non-retryable HTTP status: surface immediately.
        if (!TRANSIENT_STATUSES.has(res.status)) {
          throw new MusicBrainzHttpError(res.status, path)
        }

        // Transient HTTP status: prefer server-provided Retry-After, else
        // exponential backoff with jitter. Final failed attempt throws out.
        if (attempt === MAX_RETRIES) {
          throw new MusicBrainzHttpError(res.status, path)
        }
        // A Retry-After of 0 (or anything shorter than our own backoff) is not
        // meaningful signal to retry immediately -- during a real 503 storm it
        // was observed driving near-instant re-attempts that just re-hit the
        // same overloaded endpoint, burning all MAX_RETRIES in under a second.
        // Only let the server's value stretch the wait, never shrink it below
        // our own exponential floor.
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
        const exponential = BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 250
        const backoff = retryAfter !== null ? Math.max(retryAfter, exponential) : exponential
        console.warn(
          `[musicbrainz] HTTP ${res.status} for ${path} (attempt ${attempt + 1}/${MAX_RETRIES + 1}); retrying in ${Math.round(backoff)}ms`,
        )
        await sleep(backoff)
        lastErr = new MusicBrainzHttpError(res.status, path)
      } catch (err) {
        // HTTP statuses were classified above; only network/timeout errors
        // get here as retryable. The final attempt rethrows.
        if (err instanceof MusicBrainzHttpError) throw err
        const retryable =
          err instanceof Error &&
          (err.name === 'AbortError' ||
            err instanceof TypeError ||
            /fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|ECONNRESET/i.test(err.message))
        if (!retryable || attempt === MAX_RETRIES) {
          throw err
        }
        const backoff = BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 250
        console.warn(
          `[musicbrainz] ${errMsg(err)} for ${path} (attempt ${attempt + 1}/${MAX_RETRIES + 1}); retrying in ${Math.round(backoff)}ms`,
        )
        await sleep(backoff)
        lastErr = err
      }
    }
    // Unreachable under normal flow - loop either returns or throws above.
    throw lastErr instanceof Error ? lastErr : new Error(`MusicBrainz request failed for ${path}`)
  }

  // Uses the Lucene search endpoint (not the plain /release-group?artist=
  // browse) because the browse endpoint's `type` param only matches primary
  // type -- it does NOT exclude secondary types like "Live"/"Compilation",
  // so a browse query for "album|ep|single" still returns every live
  // bootleg release-group an artist has (e.g. 1000+ for a heavily-bootlegged
  // artist like Metallica, vs. ~84 real studio albums/EPs/singles). The
  // Lucene query below excludes anything with a secondary type in one
  // request, which is both correct and far faster to render.
  //
  // Deliberately does NOT have an option to include secondary types: for a
  // heavily-bootlegged artist (Nirvana has 521 Album/EP/Single release-groups
  // once Live/Compilation entries are let back in, vs. 43 without) that blows
  // past MB's hard 100-result page cap, and MB's arid: browse query has no
  // relevance ranking to put official releases first -- verified live that
  // "Nevermind" and "Incesticide" both fall off the first page entirely once
  // the secondary-type exclusion is dropped.
  //
  // Memoized briefly (10 min, so new releases show up soon): the same
  // artist's catalog is often asked for twice in a row, each a full
  // rate-limited MB slot. Callers get a copy so none can reorder the cached
  // list in place.
  const releaseGroupMemo = new TtlCache<MBReleaseGroup[]>(10 * 60 * 1000, 2000)
  async function getReleaseGroups(
    artistMbid: string,
    types: readonly string[] = ['Album', 'EP'],
  ): Promise<MBReleaseGroup[]> {
    const groups = await releaseGroupMemo.get(`${artistMbid}|${types.join(',')}`, () =>
      fetchReleaseGroups(artistMbid, types),
    )
    return groups.slice()
  }

  async function fetchReleaseGroups(
    artistMbid: string,
    types: readonly string[],
  ): Promise<MBReleaseGroup[]> {
    const primaryClause = types
      .map((type) => `primarytype:${type.charAt(0).toUpperCase()}${type.slice(1).toLowerCase()}`)
      .join(' OR ')
    const query = `arid:${artistMbid} AND (${primaryClause}) AND NOT secondarytype:*`
    const params = new URLSearchParams({ query, fmt: 'json', limit: '100' })
    const data = await request<{
      'release-groups': Array<{
        id: string
        title: string
        'primary-type'?: string
        'first-release-date'?: string
      }>
    }>(`/release-group/?${params}`)
    return (data['release-groups'] ?? []).map((rg) => ({
      id: rg.id,
      title: rg.title,
      type: rg['primary-type'] ?? 'Other',
      firstReleaseDate: rg['first-release-date'],
    }))
  }

  // Track titles live on releases (specific editions), not release-groups,
  // and MB has no "give me the canonical tracklist" endpoint -- browse the
  // releases under this group and use whichever one comes back first. Good
  // enough for an informational tracklist before requesting; not trying to
  // pick the "definitive" pressing.
  async function getReleaseTracks(releaseGroupMbid: string): Promise<MBTrack[]> {
    const params = new URLSearchParams({
      'release-group': releaseGroupMbid,
      inc: 'recordings',
      fmt: 'json',
      limit: '1',
    })
    const data = await request<{
      releases?: Array<{
        media?: Array<{
          tracks?: Array<{ title: string; number: string; length?: number }>
        }>
      }>
    }>(`/release?${params}`)
    const release = data.releases?.[0]
    if (!release) return []
    return (release.media ?? []).flatMap((medium) =>
      (medium.tracks ?? []).map((t) => ({
        title: t.title,
        position: t.number,
        length: t.length,
      })),
    )
  }

  async function getReleaseGroupDetail(
    releaseGroupMbid: string,
  ): Promise<MBReleaseGroupDetail | null> {
    const params = new URLSearchParams({
      'release-group': releaseGroupMbid,
      inc: 'release-groups media',
      fmt: 'json',
      limit: '100',
    })
    const data = await request<{
      releases?: Array<{
        id: string
        title: string
        barcode?: string | null
        date?: string
        status?: string
        media?: Array<{ 'track-count'?: number }>
        'release-group'?: {
          id: string
          title: string
          'primary-type'?: string
          'secondary-types'?: string[]
          'first-release-date'?: string
        }
      }>
    }>(`/release?${params}`)
    const releases = data.releases ?? []
    const rg = releases.find((r) => r['release-group'])?.['release-group']
    if (!rg) return null
    return {
      id: rg.id,
      title: rg.title,
      primaryType: rg['primary-type'],
      secondaryTypes: rg['secondary-types'] ?? [],
      firstReleaseDate: rg['first-release-date'] || undefined,
      releases: releases.map((r) => ({
        id: r.id,
        title: r.title,
        barcode: r.barcode || undefined,
        date: r.date || undefined,
        status: r.status,
        trackCount: (r.media ?? []).reduce((n, m) => n + (m['track-count'] ?? 0), 0),
      })),
    }
  }

  // MusicBrainz's "simple" search (dismax): matches the words of a free-text
  // query against recording title AND artist name together, so "missy
  // elliott get ur freak on" works without the caller knowing where the
  // artist ends and the title begins. Used to identify which song/artist the
  // user means, not to pick an album -- the top hits are usually copies of
  // the recording on compilations.
  async function searchRecordingsFreeText(
    text: string,
    limit = 15,
  ): Promise<
    Array<{ id: string; title: string; score: number; artistMbid: string; artistName: string }>
  > {
    const params = new URLSearchParams({
      query: text,
      dismax: 'true',
      fmt: 'json',
      limit: String(limit),
    })
    const data = await request<{
      recordings?: Array<{
        id: string
        title: string
        score: number
        'artist-credit'?: Array<{ name: string; artist: { id: string; name: string } }>
      }>
    }>(`/recording/?${params}`)
    return (data.recordings ?? []).flatMap((r) => {
      const credit = r['artist-credit']?.[0]
      return credit
        ? [
            {
              id: r.id,
              title: r.title,
              score: r.score,
              artistMbid: credit.artist.id,
              artistName: credit.artist.name,
            },
          ]
        : []
    })
  }

  // One page of a song's recordings under one artist's own name, each with
  // the release-groups it appears on -- read from the release list every
  // search hit already embeds, instead of a follow-up lookup per recording.
  // MusicBrainz scores every same-titled copy identically (confirmed live:
  // 103 "Get Ur Freak On" recordings by Missy Elliott, all score 100, the
  // studio album's copy 55th), so sampling the top few hits and looking each
  // up -- the old approach -- routinely missed the original album. Only
  // official releases credited to this artist count (not Various Artists
  // compilations); each release-group's date is its earliest release's.
  async function searchArtistRecordingReleaseGroups(
    trackName: string,
    artistMbid: string,
    options: { limit?: number; offset?: number; releaseGroupIds?: string[] } = {},
  ): Promise<{
    total: number
    recordings: Array<{
      recordingMbid: string
      recordingTitle: string
      recordingDisambiguation?: string
      releaseGroups: MBReleaseGroup[]
    }>
  }> {
    // The title's words, not an exact phrase: MusicBrainz tokenizes "No.5"
    // as one word, so the phrase "Mambo No 5" never matched Lou Bega's album
    // copy titled "Mambo No.5 (A Little bit Of…)". Constrained to the artist,
    // looser matching stays small, and callers filter titles themselves.
    // Lucene syntax characters are dropped rather than escaped.
    const terms = trackName.replace(/[+\-!(){}[\]^"~*?:\\/&|]/g, ' ').trim()
    // releaseGroupIds narrows the search to recordings on those albums --
    // the reliable way to ask "which of this artist's studio albums has this
    // song" when hundreds of equally-scored copies would otherwise bury it.
    const rgClause = options.releaseGroupIds?.length
      ? ` AND rgid:(${options.releaseGroupIds.join(' OR ')})`
      : ''
    const params = new URLSearchParams({
      query: `recording:(${terms}) AND arid:${artistMbid}${rgClause}`,
      fmt: 'json',
      limit: String(options.limit ?? 100),
      offset: String(options.offset ?? 0),
    })
    const data = await request<{
      count?: number
      recordings?: Array<{
        id: string
        title: string
        disambiguation?: string
        'artist-credit'?: Array<{ artist: { id: string } }>
        releases?: Array<{
          date?: string
          status?: string
          'artist-credit'?: Array<{ artist: { id: string } }>
          'release-group'?: {
            id: string
            title: string
            'primary-type'?: string
            'secondary-types'?: string[]
          }
        }>
      }>
    }>(`/recording/?${params}`)

    const recordings = (data.recordings ?? []).map((recording) => {
      const byReleaseGroup = new Map<string, MBReleaseGroup>()
      for (const release of recording.releases ?? []) {
        const rg = release['release-group']
        if (!rg) continue
        if (release.status && release.status !== 'Official') continue
        // MusicBrainz omits a release's artist-credit when it's the same as
        // the recording's (confirmed live: Ken Mellons' self-titled album has
        // artist-credit null), so a missing one means "the recording's".
        const credit = release['artist-credit'] ?? recording['artist-credit'] ?? []
        const creditIds = credit.map((c) => c.artist.id)
        if (!creditIds.includes(artistMbid)) continue
        const date = release.date || undefined
        const existing = byReleaseGroup.get(rg.id)
        if (existing) {
          if (date && (!existing.firstReleaseDate || date < existing.firstReleaseDate)) {
            existing.firstReleaseDate = date
          }
          continue
        }
        byReleaseGroup.set(rg.id, {
          id: rg.id,
          title: rg.title,
          type: rg['primary-type'] ?? 'Other',
          firstReleaseDate: date,
          secondaryTypes: rg['secondary-types'],
        })
      }
      return {
        recordingMbid: recording.id,
        recordingTitle: recording.title,
        recordingDisambiguation: recording.disambiguation || undefined,
        releaseGroups: [...byReleaseGroup.values()],
      }
    })
    return { total: data.count ?? recordings.length, recordings }
  }

  /** An artist's name by MusicBrainz id. */
  async function getArtistName(artistMbid: string): Promise<string | null> {
    const data = await request<{ name?: string }>(`/artist/${artistMbid}?fmt=json`)
    return data.name ?? null
  }

  /** A release group's title and credited artist, by MusicBrainz id. */
  async function getReleaseGroupSummary(
    releaseGroupMbid: string,
  ): Promise<{ title: string; artistName: string } | null> {
    const data = await request<{
      title?: string
      'artist-credit'?: Array<{ name: string; joinphrase?: string }>
    }>(`/release-group/${releaseGroupMbid}?inc=artist-credits&fmt=json`)
    const credit = data['artist-credit']?.[0]?.name
    return data.title && credit ? { title: data.title, artistName: credit } : null
  }

  return {
    getArtistName,
    getReleaseGroupSummary,
    getReleaseGroups,
    getReleaseTracks,
    getReleaseGroupDetail,
    searchRecordingsFreeText,
    searchArtistRecordingReleaseGroups,
  }
}
