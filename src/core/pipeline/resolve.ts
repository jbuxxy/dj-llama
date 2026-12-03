import { isSyntheticArtistId } from '@/core/catalog/artist-id'
import { type AudiodbClient, RateLimitedError } from '@/core/clients/audiodb'
import type { ResolvedArtist } from '@/core/types'

// What Discover's catalog resolver (resolve-catalog.ts) shares: album pick
// types, artist photos, and merging picks that land on the same album.

interface FanartClient {
  getArtistImages: (mbid: string) => Promise<{ url?: string; logoUrl?: string }>
}

interface MusicinfoClient {
  lookupArtistImages: (mbid: string) => Promise<{ url?: string; logoUrl?: string }>
}

/** A recommendable album from the music catalog (Apple Music, Deezer fallback). */
export type CatalogAlbumPick = {
  /** "apple:123" */
  id: string
  title: string
  kind: 'album' | 'ep' | 'single' | 'compilation' | 'live'
  releaseDate?: string
  coverUrl?: string
}

/**
 * Where recommended albums come from. When given, every album pick is a
 * real release in Apple Music: suggested titles and new releases are looked
 * up there (and dropped if it's live, a compilation or not listed), and
 * artists without a suggestion get their newest studio album.
 */
export type AlbumCatalog = {
  findAlbum: (artistName: string, title: string) => Promise<CatalogAlbumPick | null>
  newestStudioAlbum: (artistName: string) => Promise<CatalogAlbumPick | null>
}

// Successful image lookups, shared across scans: the same artists recur
// scan after scan, and each miss walks AudioDB -> fanart -> musicinfo.
// Only hits are kept, so a newly-added image upstream is
// still found next time. The admin "refresh artist data" rescan calls
// fetchArtistImage directly to bypass this.
const IMAGE_HIT_TTL_MS = 12 * 60 * 60 * 1000
const IMAGE_HIT_MAX = 5000
const imageHits = new Map<string, { at: number; url: string; logoUrl?: string }>()

export async function fetchArtistImageCached(
  ...args: Parameters<typeof fetchArtistImage>
): ReturnType<typeof fetchArtistImage> {
  const [mbid] = args
  const hit = imageHits.get(mbid)
  if (hit && Date.now() - hit.at < IMAGE_HIT_TTL_MS) {
    return { url: hit.url, logoUrl: hit.logoUrl, failed: false }
  }
  const result = await fetchArtistImage(...args)
  if (result.url) {
    if (imageHits.size >= IMAGE_HIT_MAX) {
      const oldest = imageHits.keys().next().value
      if (oldest !== undefined) imageHits.delete(oldest)
    }
    imageHits.set(mbid, { at: Date.now(), url: result.url, logoUrl: result.logoUrl })
  }
  return result
}

export async function fetchArtistImage(
  mbid: string,
  name: string,
  audiodb?: AudiodbClient | null,
  fanart?: FanartClient | null,
  musicinfo?: MusicinfoClient | null,
): Promise<{ url?: string; logoUrl?: string; failed: boolean }> {
  // DJ Llama's own artist ids (artist-id.ts) mean nothing to services keyed
  // by MusicBrainz id: look those artists up by name only.
  if (isSyntheticArtistId(mbid)) {
    fanart = null
    musicinfo = null
  }
  let audiodbCompleted = !audiodb

  // Primary: AudioDB (MBID first, then name search when MBID yields nothing).
  // A rate-limit error skips straight to the fallback chain (no name search).
  if (audiodb) {
    try {
      const byMbid = isSyntheticArtistId(mbid)
        ? { url: undefined }
        : await audiodb.getArtistImages(mbid)
      if (byMbid.url) return { ...byMbid, failed: false }
      if (name) {
        const byName = await audiodb.searchArtistByName(name)
        if (byName.url) return { ...byName, failed: false }
      }
      audiodbCompleted = true
    } catch (err) {
      if (!(err instanceof RateLimitedError)) {
        console.warn(`[resolve] audiodb image lookup failed for ${mbid}:`, err)
      }
    }
  }

  // Fallback chain: fanart.tv -> musicinfo.pro.
  // AudioDB stays the sequential primary above; the remaining fallbacks only
  // fire when it misses, so we run them concurrently and pick the first hit by
  // priority order (fanart > musicinfo) to match the old short-circuit
  // winner while shaving the tail latency of the miss case.
  type Hit = { url?: string; logoUrl?: string }
  type LookupOutcome = { hit: Hit | null; completed: boolean }
  const tasks: Array<{ priority: number; run: () => Promise<LookupOutcome> }> = []

  if (fanart) {
    tasks.push({
      priority: 1,
      run: async () => {
        try {
          const result = await fanart.getArtistImages(mbid)
          return { hit: result.url ? result : null, completed: true }
        } catch (err) {
          console.warn(`[resolve] fanart.tv image lookup failed for ${mbid}:`, err)
          return { hit: null, completed: false }
        }
      },
    })
  }

  if (musicinfo) {
    tasks.push({
      priority: 2,
      run: async () => {
        try {
          const result = await musicinfo.lookupArtistImages(mbid)
          return { hit: result.url ? result : null, completed: true }
        } catch (err) {
          console.warn(`[resolve] musicinfo image lookup failed for ${mbid}:`, err)
          return { hit: null, completed: false }
        }
      },
    })
  }

  const settled = await Promise.allSettled(tasks.map((task) => task.run()))
  const hit = tasks
    .map((task, i) => {
      const result = settled[i]
      return {
        priority: task.priority,
        value: result?.status === 'fulfilled' ? result.value.hit : null,
      }
    })
    .filter((candidate) => candidate.value?.url)
    .sort((a, b) => a.priority - b.priority)[0]

  if (hit?.value) return { ...hit.value, failed: false }

  const hasConfiguredProvider = Boolean(audiodb ?? fanart ?? musicinfo)
  const allFallbacksCompleted = settled.every(
    (result) => result.status === 'fulfilled' && result.value.completed,
  )
  const completeMiss = hasConfiguredProvider && audiodbCompleted && allFallbacksCompleted

  if (!completeMiss) return { failed: false }
  return { failed: !fanart && !musicinfo }
}

export type TrackCandidate = {
  artistName: string
  trackName: string
  /** Recording MBID, when the signal carried one directly. */
  recordingMbid?: string
  similarityScore: number
  aiReasoning?: string
  source: string
}

/**
 * Merges resolved picks that land on the same real (artist,
 * release-group) pair -- e.g. the artist-similarity and track-similarity AI
 * passes both independently suggesting a track from the same album -- into one
 * ResolvedArtist with both `discoveries` entries combined. This is what lets
 * score()'s existing multi-source-consensus calc (`uniqueSources.size / 4`)
 * apply at the track level exactly as it already does for artist-similarity,
 * with zero changes to score.ts itself.
 */
export function mergeTrackResolutions(resolutions: ResolvedArtist[]): ResolvedArtist[] {
  const byKey = new Map<string, ResolvedArtist>()
  for (const r of resolutions) {
    const key = `${r.artistKey}::${r.releaseGroupMbid}`
    const existing = byKey.get(key)
    if (existing) {
      existing.discoveries.push(...r.discoveries)
    } else {
      byKey.set(key, { ...r, discoveries: [...r.discoveries] })
    }
  }
  return [...byKey.values()]
}
