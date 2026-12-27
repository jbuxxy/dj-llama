import { basename, dirname } from 'node:path'
import { albumTitleKey } from '@/core/catalog/album-title'
import { durationTolerance, titleMatches } from '@/core/catalog/match'
import type { CatalogAlbum, CatalogTrack } from '@/core/catalog/types'
import { normalize, stripTrailingParenthetical } from '@/core/targets/playlist-match'

// Albums in the library with songs missing. Two ways to know: the tracklist
// of an album DJ Llama fetched (exact, with names), or a gap in a folder's
// track numbers (songs missing off the end can't be seen that way).

export type LibraryAlbumSong = {
  id: number
  path: string
  title: string
  artistName: string
  albumArtist: string | null
  albumTitle: string | null
  isrc: string | null
  trackNumber: number | null
  discNumber: number | null
  durationMs: number | null
  /** The file's own tag: album / single / ep / ... */
  releaseType: string | null
}
export type FetchedAlbum = {
  downloadId: number
  artistName: string
  title: string
  album: CatalogAlbum | null
  tracks: Array<Partial<CatalogTrack> & { title: string }>
}
export type IncompleteAlbum = {
  /** 'd:<download id>' or 'f:<folder>'. */
  key: string
  title: string
  artistName: string
  coverUrl: string | null
  /** A song of it in the library, whose file may hold the cover. */
  coverSongId: number | null
  have: number
  /** Null when only a gap in the numbers shows songs are missing. */
  total: number | null
  missing: Array<{ disc: number; track: number | null; title: string | null }>
}

const isSame = (s: LibraryAlbumSong, t: FetchedAlbum['tracks'][number]) =>
  (!!t.isrc && s.isrc === t.isrc) ||
  (titleMatches(s.title, t.title) &&
    (s.durationMs == null ||
      t.durationMs == null ||
      Math.abs(s.durationMs - t.durationMs) <= durationTolerance(t.durationMs)))

/** Words only: "Are You Jimmy Ray!" is "Are You Jimmy Ray?". */
const words = (t: string) =>
  normalize(t)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
/** One song under all its mixes: "Anywhere (with rap)" is "Anywhere". */
const bare = (title: string) =>
  words(stripTrailingParenthetical(title.replace(/\s+[-–—]\s+.*$/, '') || title))

const SINGLE_MAX = 6

/**
 * A single, with whatever mixes and B-sides it came with, rather than an
 * album. Tags settle it when there are any; whole albums do turn up tagged as
 * singles, so not for a long one. Otherwise it's a release named after its
 * own song, holding little besides that song.
 */
export function isSingleRelease(r: {
  title: string
  songTitles: string[]
  /** Songs on it, as far as known. */
  size: number
  releaseTypes: Array<string | null>
}): boolean {
  const types = new Set(r.releaseTypes.flatMap((t) => (t ? [t.toLowerCase()] : [])))
  if (types.has('album') || types.has('ep') || /\bEP$/i.test(r.title)) return false
  if (/\s-\s*single$/i.test(r.title)) return true
  if (types.has('single') && r.size <= SINGLE_MAX) return true
  const songs = new Set(r.songTitles.map(bare).filter(Boolean))
  const name = ` ${words(r.title)} `
  if (![...songs].some((s) => name.includes(` ${s} `))) return false
  return songs.size === 1 || (songs.size === 2 && r.size <= SINGLE_MAX)
}

/** Track numbers skipped in one folder. */
export function numberGaps(songs: LibraryAlbumSong[]): Array<{ disc: number; track: number }> {
  // Untagged songs, or "101" for disc 1 track 1: the numbers say nothing.
  if (songs.length < 2 || songs.some((s) => !s.trackNumber || s.trackNumber > 100)) return []
  const discs = new Map<number, Set<number>>()
  for (const s of songs) {
    const d = s.discNumber ?? 1
    discs.set(d, (discs.get(d) ?? new Set()).add(s.trackNumber as number))
  }
  const out: Array<{ disc: number; track: number }> = []
  let last = 0
  for (const [disc, have] of [...discs].sort((a, b) => a[0] - b[0])) {
    const min = Math.min(...have)
    const max = Math.max(...have)
    // Some albums keep counting from one disc to the next.
    for (let n = last > 0 && min > last ? last + 1 : 1; n <= max; n++) {
      if (!have.has(n)) out.push({ disc, track: n })
    }
    last = max
  }
  return out
}

export function findIncompleteAlbums(
  songs: LibraryAlbumSong[],
  fetched: FetchedAlbum[],
): IncompleteAlbum[] {
  const folders = new Map<string, LibraryAlbumSong[]>()
  for (const s of songs) {
    const dir = dirname(s.path)
    const list = folders.get(dir)
    if (list) list.push(s)
    else folders.set(dir, [s])
  }
  const byTitle = new Map<string, string[]>()
  for (const [dir, list] of folders) {
    for (const key of new Set(
      list.flatMap((s) => (s.albumTitle ? [albumTitleKey(s.albumTitle)] : [])),
    )) {
      byTitle.set(key, [...(byTitle.get(key) ?? []), dir])
    }
  }

  const out: IncompleteAlbum[] = []
  const known = new Set<string>()
  const seen = new Set<string>()
  // Newest first: the latest tracklist speaks for the album.
  for (const f of [...fetched].sort((a, b) => b.downloadId - a.downloadId)) {
    if (f.tracks.length < 2) continue
    // Another artist's album of the same name shares no songs with this one.
    const dirs = (byTitle.get(albumTitleKey(f.title)) ?? []).filter((d) =>
      folders.get(d)?.some((s) => f.tracks.some((t) => isSame(s, t))),
    )
    if (dirs.length === 0) continue
    const id = dirs.sort().join('\n')
    if (seen.has(id)) continue
    seen.add(id)
    for (const d of dirs) known.add(d)
    const own = dirs.flatMap((d) => folders.get(d) ?? [])
    const missing = f.tracks.filter((t) => !own.some((s) => isSame(s, t)))
    if (missing.length === 0) continue
    const single =
      f.album?.isSingle ||
      isSingleRelease({
        title: f.title,
        songTitles: f.tracks.map((t) => t.title),
        size: f.tracks.length,
        releaseTypes: own.map((s) => s.releaseType),
      })
    if (single) continue
    out.push({
      key: `d:${f.downloadId}`,
      title: f.title,
      artistName: f.artistName,
      coverUrl: f.album?.coverUrl ?? null,
      coverSongId: own[0]?.id ?? null,
      have: f.tracks.length - missing.length,
      total: f.tracks.length,
      missing: missing.map((t) => ({
        disc: t.discNumber ?? 1,
        track: t.trackNumber ?? null,
        title: t.title,
      })),
    })
  }
  for (const [dir, list] of folders) {
    if (known.has(dir)) continue
    const gaps = numberGaps(list)
    if (gaps.length === 0) continue
    const first = list[0] as LibraryAlbumSong
    const single = isSingleRelease({
      title: first.albumTitle ?? basename(dir),
      songTitles: list.map((s) => s.title),
      size: list.length + gaps.length,
      releaseTypes: list.map((s) => s.releaseType),
    })
    if (single) continue
    const oneArtist = list.every((s) => s.artistName === first.artistName)
    out.push({
      key: `f:${dir}`,
      title: first.albumTitle ?? basename(dir),
      artistName: first.albumArtist ?? (oneArtist ? first.artistName : 'Various Artists'),
      coverUrl: null,
      coverSongId: first.id,
      have: list.length,
      total: null,
      missing: gaps.map((g) => ({ ...g, title: null })),
    })
  }
  return out.sort(
    (a, b) => a.artistName.localeCompare(b.artistName) || a.title.localeCompare(b.title),
  )
}
