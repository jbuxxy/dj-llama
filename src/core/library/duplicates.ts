import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { durationTolerance } from '@/core/catalog/match'
import {
  isAlternateVersionCandidate,
  normalize,
  stripTrailingParenthetical,
} from '@/core/targets/playlist-match'
import type { libraryTracks } from '@/db/schema'
import { type DuplicateCopy, type DuplicateSet, removableFor, tier } from './duplicate-rules'

// Finding the same song more than once in the library, and suggesting which
// copy to keep. Pure: no database, disk or Plex here.

export type LibraryTrackRow = typeof libraryTracks.$inferSelect

const SAME_LENGTH_MS = 3_000
const ISRC = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/

export const setIdFor = (paths: string[]) =>
  createHash('sha1')
    .update([...paths].sort().join('\n'))
    .digest('hex')
    .slice(0, 20)

/** Same ISRC is only trusted with a matching length and title: some files carry junk ones. */
function sameRecording(a: LibraryTrackRow, b: LibraryTrackRow): boolean {
  if (a.durationMs == null || b.durationMs == null) return false
  if (Math.abs(a.durationMs - b.durationMs) > durationTolerance(a.durationMs)) return false
  const [x, y] = [normalize(a.title), normalize(b.title)]
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  // "The Raven I" / "The Raven I (From The Hunger Games: ...)"
  return !!short && (long === short || long.startsWith(`${short} `))
}

export function findDuplicateSets(
  rows: LibraryTrackRow[],
  folderCounts: Map<string, number>,
): DuplicateSet[] {
  const parent = rows.map((_, i) => i)
  const find = (i: number): number => {
    let r = i
    while (parent[r] !== r) r = parent[r] as number
    parent[i] = r
    return r
  }
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b)
  }
  const bucket = (key: (r: LibraryTrackRow) => string | null) => {
    const m = new Map<string, number[]>()
    rows.forEach((r, i) => {
      const k = key(r)
      if (k) m.set(k, [...(m.get(k) ?? []), i])
    })
    return m.values()
  }

  // Same artist and title, same length; live and studio takes stay apart.
  for (const idx of bucket((r) =>
    r.durationMs == null
      ? null
      : `${r.matchKey}|${isAlternateVersionCandidate({ title: r.title, album: r.albumTitle ?? undefined })}`,
  )) {
    idx.sort((a, b) => (rows[a]?.durationMs ?? 0) - (rows[b]?.durationMs ?? 0))
    let first = idx[0] as number
    for (const i of idx.slice(1)) {
      if ((rows[i]?.durationMs ?? 0) - (rows[first]?.durationMs ?? 0) <= SAME_LENGTH_MS) {
        union(i, first)
      } else first = i
    }
  }
  for (const idx of bucket((r) => (r.isrc && ISRC.test(r.isrc) ? r.isrc : null))) {
    // More than a handful of files under one ISRC is bad tagging.
    if (idx.length > 12) continue
    for (let a = 0; a < idx.length; a++) {
      for (let b = a + 1; b < idx.length; b++) {
        const [i, j] = [idx[a] as number, idx[b] as number]
        if (sameRecording(rows[i] as LibraryTrackRow, rows[j] as LibraryTrackRow)) union(i, j)
      }
    }
  }

  const groups = new Map<number, LibraryTrackRow[]>()
  rows.forEach((r, i) => {
    const root = find(i)
    groups.set(root, [...(groups.get(root) ?? []), r])
  })
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => toSet(g, folderCounts))
    .sort((a, b) => a.artistName.localeCompare(b.artistName) || a.title.localeCompare(b.title))
}

/** Up to three songs: tagged as a single, or in a folder named after this song. */
function isSingle(r: LibraryTrackRow, folderCount: number): boolean {
  const type = r.releaseType?.toLowerCase()
  // Whole albums turn up tagged as singles; the folder's size says otherwise.
  if (folderCount > 3 || type === 'album' || type === 'ep') return false
  if (type === 'single') return true
  if (!r.albumTitle || /\s-\s*single$/i.test(r.albumTitle)) return true
  const bare = (t: string) => normalize(stripTrailingParenthetical(t))
  return bare(r.albumTitle) === bare(r.title)
}

function toSet(group: LibraryTrackRow[], folderCounts: Map<string, number>): DuplicateSet {
  const copies = group.map((r): DuplicateCopy & { compilation: boolean; suspect: boolean } => {
    const folder = dirname(r.path)
    const folderCount = folderCounts.get(folder) ?? 1
    const type = r.releaseType?.toLowerCase()
    return {
      id: r.id,
      path: r.path,
      title: r.title,
      artistName: r.artistName,
      albumTitle: r.albumTitle,
      albumArtist: r.albumArtist,
      folder,
      year: r.releaseYear,
      trackNumber: r.trackNumber,
      discNumber: r.discNumber,
      durationMs: r.durationMs,
      codec: r.codec,
      bitrateKbps: r.bitrateKbps,
      qualityTier: r.qualityTier,
      folderCount,
      onAlbum: !isSingle(r, folderCount),
      compilation: type === 'compilation',
      suspect: !!r.suspectTranscode,
    }
  })
  // A full album before a single, then the better file.
  const ranked = [...copies].sort(
    (a, b) =>
      Number(b.onAlbum) - Number(a.onAlbum) ||
      Number(b.folderCount >= 4) - Number(a.folderCount >= 4) ||
      Number(a.suspect) - Number(b.suspect) ||
      tier(b.qualityTier) - tier(a.qualityTier) ||
      Number(a.compilation) - Number(b.compilation) ||
      (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0) ||
      a.path.localeCompare(b.path),
  )
  const master = ranked[0] as DuplicateCopy
  const isrcs = new Set(group.map((r) => r.isrc).filter((i) => i && ISRC.test(i)))
  const mayDiffer = isrcs.size > 1
  return {
    id: setIdFor(copies.map((c) => c.path)),
    title: master.title,
    artistName: master.artistName,
    copies: ranked.map(({ compilation: _c, suspect: _s, ...c }) => c),
    masterId: master.id,
    removeIds: mayDiffer ? [] : removableFor(copies, master.id),
    mayDiffer,
  }
}
