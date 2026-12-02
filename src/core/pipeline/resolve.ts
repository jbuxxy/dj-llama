import { isSyntheticArtistId } from '@/core/catalog/artist-id'
import { type AudiodbClient, RateLimitedError } from '@/core/clients/audiodb'
import { extractImages, type ImageEntry } from '@/core/clients/image-utils'
import type { MBReleaseGroup } from '@/core/clients/musicbrainz'
import type { ResolvedArtist } from '@/core/types'

// What Discover's catalog resolver (resolve-catalog.ts) shares: album pick
// types, artist photos, and merging picks that land on the same album. The
// release-group ranking below is the Lidarr engine's (MusicBrainz ids).

interface LidarrLookupClient {
  lookupArtist: (term: string) => Promise<unknown[]>
}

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
// scan after scan, and each miss walks AudioDB -> fanart -> musicinfo (and
// Lidarr, for callers that pass it). Only hits are kept, so a newly-added image upstream is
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
  lidarr?: LidarrLookupClient | null,
  fanart?: FanartClient | null,
  musicinfo?: MusicinfoClient | null,
): Promise<{ url?: string; logoUrl?: string; failed: boolean }> {
  // DJ Llama's own artist ids (artist-id.ts) mean nothing to services keyed
  // by MusicBrainz id: look those artists up by name only.
  if (isSyntheticArtistId(mbid)) {
    lidarr = null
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

  // Fallback chain: Lidarr -> fanart.tv -> musicinfo.pro.
  // AudioDB stays the sequential primary above; the remaining fallbacks only
  // fire when it misses, so we run them concurrently and pick the first hit by
  // priority order (Lidarr > fanart > musicinfo) to match the old short-circuit
  // winner while shaving the tail latency of the miss case.
  type Hit = { url?: string; logoUrl?: string }
  type LookupOutcome = { hit: Hit | null; completed: boolean }
  const tasks: Array<{ priority: number; run: () => Promise<LookupOutcome> }> = []

  if (lidarr) {
    tasks.push({
      priority: 0,
      run: async () => {
        try {
          const results = await lidarr.lookupArtist(`lidarr:${mbid}`)
          const artist = results[0] as { images?: ImageEntry[] } | undefined
          if (artist?.images?.length) {
            const extracted = extractImages(artist.images)
            if (extracted.url) return { hit: extracted, completed: true }
          }
          return { hit: null, completed: true }
        } catch (err) {
          console.warn(`[resolve] Lidarr image lookup failed for ${mbid}:`, err)
          return { hit: null, completed: false }
        }
      },
    })
  }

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

  const hasConfiguredProvider = Boolean(audiodb ?? lidarr ?? fanart ?? musicinfo)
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

// Secondary types that still describe a genuinely different recording/edit
// (not just a different packaging of the same original performance) --
// these are dropped outright regardless of tier, same as before: a remix or
// soundtrack cut is never an acceptable substitute for the track itself.
const DISQUALIFYING_SECONDARY_TYPES = new Set([
  'Remix',
  'Soundtrack',
  'Spokenword',
  'Interview',
  'Audiobook',
  'Audio drama',
  'DJ-mix',
  'Mixtape/Street',
  'Demo',
  'Field recording',
])

/**
 * A recording can appear on several release-groups (the original album, a
 * greatest-hits compilation, an EP, a single, a live album, a reissue,
 * etc.) -- ranked so a genuine original release always wins over a
 * repackaging, and a repackaging always wins over a live recording of the
 * same performance:
 *   0. Album (a true studio album, no secondary type)
 *   1. Compilation (e.g. "Greatest Hits") -- still the same studio
 *      recording, just repackaged, so it's a fine substitute when no true
 *      original album is available
 *   2. EP
 *   3. Single/Other (an artist's own original single -- e.g. an artist who
 *      releases mostly singles rather than albums)
 *   4. Live or Broadcast (e.g. a BBC session) -- last resort; only picked
 *      when nothing above is available
 * A release group carrying both Compilation and Live/Broadcast (a "live
 * greatest hits") is treated as Live/Broadcast, the worse of the two. Anything with a
 * different-recording secondary type (Remix/Soundtrack/etc., see
 * DISQUALIFYING_SECONDARY_TYPES) is dropped outright, not merely
 * deprioritized -- unlike a compilation or live cut, that's not the same
 * recording at all. Within a tier, earliest release date wins, as the proxy
 * for "the original album/single this track is from" rather than a later
 * repackaging.
 * Returns undefined when every release-group for this recording carries a
 * disqualifying secondary type -- which, with `excludeLive`, now includes
 * Live/Broadcast too (see that option below).
 */
// pickBestReleaseGroup's ranking for one release-group (lower = more likely
// the original album the track came from); undefined = disqualified. Exported
// so callers ranking several candidates (manual track search) use the exact
// same rules.
export function originalReleaseTier(
  rg: MBReleaseGroup,
  options?: { excludeLive?: boolean },
): number | undefined {
  const secondary = rg.secondaryTypes ?? []
  if (secondary.some((t) => DISQUALIFYING_SECONDARY_TYPES.has(t))) return undefined
  if (secondary.includes('Live') || secondary.includes('Broadcast')) {
    return options?.excludeLive ? undefined : 4
  }
  if (secondary.includes('Compilation')) return 1
  if (rg.type === 'Album') return 0
  if (rg.type === 'EP') return 2
  return 3
}

export function pickBestReleaseGroup(
  releaseGroups: MBReleaseGroup[],
  options?: {
    // Live/Broadcast is tier 4 (last resort) by default -- right for an
    // explicit user action like song-identify, where the thing playing
    // really might *be* a live recording and reporting it as the studio
    // original would misidentify it. The automated paths that request
    // albums the user never specifically asked for (track-based
    // recommendation discovery, playlist-import's missing-track resolution)
    // pass this instead: a live album is never an acceptable stand-in for
    // "the album" there, confirmed as an actual user complaint after a
    // recommendation surfaced one. Manual track search ranks with
    // originalReleaseTier directly and keeps live at tier 4.
    excludeLive?: boolean
  },
): MBReleaseGroup | undefined {
  const ranked = releaseGroups
    .map((rg) => ({ rg, tier: originalReleaseTier(rg, options) }))
    .filter((x): x is { rg: MBReleaseGroup; tier: number } => x.tier !== undefined)
  if (ranked.length === 0) return undefined

  return ranked.sort((a, b) => {
    const tierDiff = a.tier - b.tier
    if (tierDiff !== 0) return tierDiff
    const dateA = a.rg.firstReleaseDate
      ? Date.parse(a.rg.firstReleaseDate)
      : Number.POSITIVE_INFINITY
    const dateB = b.rg.firstReleaseDate
      ? Date.parse(b.rg.firstReleaseDate)
      : Number.POSITIVE_INFINITY
    return dateA - dateB
  })[0]?.rg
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
    const key = `${r.mbid}::${r.releaseGroupMbid}`
    const existing = byKey.get(key)
    if (existing) {
      existing.discoveries.push(...r.discoveries)
    } else {
      byKey.set(key, { ...r, discoveries: [...r.discoveries] })
    }
  }
  return [...byKey.values()]
}
