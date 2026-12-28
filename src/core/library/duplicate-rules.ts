import { type QualityTier, tierRank } from '@/core/acquire/quality'

// What a duplicate set looks like and what may be removed from it. Shared by
// the server and the Duplicates page, so nothing here may need Node.

export const tier = (t: string | null) => (t ? tierRank(t as QualityTier) : -1)

export type DuplicateCopy = {
  id: number
  path: string
  title: string
  artistName: string
  albumTitle: string | null
  albumArtist: string | null
  /** The copy's folder: what "use this album as master" goes by. */
  folder: string
  year: number | null
  trackNumber: number | null
  discNumber: number | null
  durationMs: number | null
  codec: string | null
  bitrateKbps: number | null
  qualityTier: string | null
  /** Filed on an album (whole or not), rather than as a single. */
  onAlbum: boolean
  /** Songs in the copy's folder. */
  folderCount: number
}

export type DuplicateSet = {
  /** Changes whenever the copies do, so a stale page can't act on a new set. */
  id: string
  title: string
  artistName: string
  copies: DuplicateCopy[]
  masterId: number
  /** Copies that can go without leaving a gap in another album. */
  removeIds: number[]
  /** Different ISRCs: maybe a remaster, or a clean version. */
  mayDiffer: boolean
}

/**
 * What to remove by default once `masterId` is kept: singles only. Copies on
 * other albums are shown but never marked, and neither is a single that
 * sounds better than the master.
 */
export function removableFor(copies: DuplicateCopy[], masterId: number): number[] {
  const master = copies.find((c) => c.id === masterId)
  if (!master) return []
  return copies
    .filter(
      (c) => c.id !== masterId && !c.onAlbum && tier(c.qualityTier) <= tier(master.qualityTier),
    )
    .map((c) => c.id)
}

/** Singles left unmarked only because they sound better than the master. */
export function betterSingles(copies: DuplicateCopy[], masterId: number): number[] {
  const master = copies.find((c) => c.id === masterId)
  if (!master) return []
  return copies
    .filter(
      (c) => c.id !== masterId && !c.onAlbum && tier(c.qualityTier) > tier(master.qualityTier),
    )
    .map((c) => c.id)
}

export type SetWarnings = {
  /** Albums that will miss this song. */
  gaps: string[]
  /** A removed copy sounds better than the master. */
  lowerQuality: boolean
}

export function warningsFor(
  copies: DuplicateCopy[],
  masterId: number,
  removeIds: number[],
): SetWarnings {
  const removed = copies.filter((c) => removeIds.includes(c.id))
  const kept = copies.filter((c) => !removeIds.includes(c.id))
  const master = copies.find((c) => c.id === masterId)
  return {
    gaps: [
      ...new Set(
        removed
          .filter((c) => c.onAlbum && !kept.some((k) => k.folder === c.folder))
          .map((c) => c.albumTitle ?? c.folder),
      ),
    ],
    lowerQuality: removed.some((c) => tier(c.qualityTier) > tier(master?.qualityTier ?? null)),
  }
}
