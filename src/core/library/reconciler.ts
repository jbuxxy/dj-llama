import { isValidMbid } from '@/core/validation'
import type { LibrarySyncCounts } from '@/db/schema'
import { normalizeArtistName } from './normalize'
import type { LibraryArtist } from './sources/types'

export type ReconciledArtist = {
  sourceArtistId: string
  name: string
  nameNormalized: string
  mbid: string | null
  matchMethod: 'mbid' | 'name_exact' | 'name_anchored' | 'name_disambiguated' | null
  matchConfidence: number | null
  unreconciledReason?: 'no_candidate' | 'ambiguous' | 'override_skip'
  genres: string[]
}

export type ReconcilerOverride = { correctMbid: string | null }

export type ReconcilerContext = {
  userId: number | null
  overrides: Map<string, ReconcilerOverride>
  /**
   * Look up cached, already-reconciled rows from library_artists by normalized name.
   * Used for the Step 2 cache short-circuit. Returns rows the user can see
   * (own per-user rows + global rows) where mbid IS NOT NULL.
   */
  cacheLookup: (
    nameNormalized: string,
  ) => Promise<Array<{ mbid: string; name: string; source: string }>>
  /** Mutable accumulator updated as the run progresses; surfaced to UI */
  counts: LibrarySyncCounts
}

function matchedRow(
  artist: LibraryArtist,
  nameNormalized: string,
  mbid: string,
  method: NonNullable<ReconciledArtist['matchMethod']>,
  confidence: number,
): ReconciledArtist {
  return {
    sourceArtistId: artist.sourceArtistId,
    name: artist.name,
    nameNormalized,
    mbid,
    matchMethod: method,
    matchConfidence: confidence,
    genres: artist.genres ?? [],
  }
}

function unreconciledRow(
  artist: LibraryArtist,
  nameNormalized: string,
  reason: NonNullable<ReconciledArtist['unreconciledReason']>,
): ReconciledArtist {
  return {
    sourceArtistId: artist.sourceArtistId,
    name: artist.name,
    nameNormalized,
    mbid: null,
    matchMethod: null,
    matchConfidence: null,
    unreconciledReason: reason,
    genres: artist.genres ?? [],
  }
}

/**
 * A source artist's MusicBrainz id, without asking MusicBrainz: an admin
 * override, else the id from the source's own tags, else the id a same-name
 * artist already has. Otherwise none (ownership is matched by name).
 */
export async function reconcileArtist(
  artist: LibraryArtist,
  sourceId: string,
  ctx: ReconcilerContext,
): Promise<ReconciledArtist> {
  ctx.counts.total += 1
  const nameNormalized = normalizeArtistName(artist.name)

  // Step 0: override
  const override = ctx.overrides.get(`${sourceId}:${artist.sourceArtistId}`)
  if (override) {
    if (override.correctMbid === null) {
      return unreconciledRow(artist, nameNormalized, 'override_skip')
    }
    ctx.counts.matchedMbid += 1
    return matchedRow(artist, nameNormalized, override.correctMbid, 'mbid', 1.0)
  }

  // Step 1: source-provided MBID
  if (isValidMbid(artist.mbid)) {
    ctx.counts.matchedMbid += 1
    return matchedRow(artist, nameNormalized, artist.mbid, 'mbid', 1.0)
  }

  // Step 2: a same-name artist's id. The same artist usually has several
  // rows (this source's last snapshot, other sources) agreeing on one MBID;
  // genuinely different MBIDs are ambiguous and get none.
  const cachedMbids = new Set((await ctx.cacheLookup(nameNormalized)).map((r) => r.mbid))
  if (cachedMbids.size === 1) {
    const [mbid] = cachedMbids
    ctx.counts.cacheHits += 1
    ctx.counts.matchedNameAnchored += 1
    return matchedRow(artist, nameNormalized, mbid as string, 'name_anchored', 0.85)
  }

  // No MusicBrainz lookups: an artist without an id from its source or a
  // same-name artist simply has none. Ownership checks match by name.
  return unreconciledRow(artist, nameNormalized, 'no_candidate')
}
