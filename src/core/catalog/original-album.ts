import type { CatalogAlbum, CatalogTrack } from './types'

// Which album did this recording *originally* come out on? Fed every
// release a provider lists for one ISRC (see CatalogProvider.byIsrc +
// searchTrack), it picks the one a person would call "the album":
//
// 1. Never a DJ mix, karaoke, or live album.
// 2. A real artist album/EP beats a single, and both beat a compilation --
//    but a compilation still wins when it's all there is, because
//    soundtracks are flagged as compilations and are often the genuine
//    original source (confirmed live 2026-12: GTA VI: The Album, Top Gun).
// 3. Earliest release date wins within that tier. Apple carries original
//    dates, so a remaster/re-release sorts after the original.
// 4. Same date: prefer the plain edition over Deluxe/Expanded/Super
//    Deluxe, then fewer tracks (Appetite For Destruction 12 tracks vs the
//    51-track Super Deluxe, both dated 1987-07-21).

const EXCLUDED =
  /\b(dj mix|mixed|karaoke|live at|live in|live from|\(live\)|unplugged|in concert)\b/i
const EDITION = /\b(deluxe|expanded|super deluxe|anniversary|edition|remaster(ed)?|bonus)\b/i
const SINGLE_SUFFIX = /\s-\s(single|ep)$/i

export type AlbumTier = 0 | 1 | 2 // 0 = album/EP, 1 = single, 2 = compilation

// Apple only flags various-artist compilations; an artist's own
// greatest-hits ("Everything's Kool & The Gang (Greatest Hits & More)")
// comes back isCompilation=false, so catch those by title.
const ARTIST_COMPILATION =
  /\b(greatest hits|best of|the very best|essential|anthology|the collection|hits collection|gold|definitive|retrospective|singles collection)\b/i

export function albumTier(album: CatalogAlbum): AlbumTier {
  if (album.isCompilation || ARTIST_COMPILATION.test(album.title)) return 2
  if (album.isSingle || SINGLE_SUFFIX.test(album.title)) return 1
  return 0
}

function dateKey(album: CatalogAlbum): string {
  // Unknown dates sort last; a bare year sorts as Jan 1 of that year.
  const d = album.releaseDate
  if (!d) return '9999-99-99'
  return d.length === 4 ? `${d}-01-01` : d
}

function compare(a: CatalogAlbum, b: CatalogAlbum): number {
  const tier = albumTier(a) - albumTier(b)
  if (tier !== 0) return tier
  const date = dateKey(a).localeCompare(dateKey(b))
  if (date !== 0) return date
  const edition = Number(EDITION.test(a.title)) - Number(EDITION.test(b.title))
  if (edition !== 0) return edition
  return (a.trackCount ?? Number.MAX_SAFE_INTEGER) - (b.trackCount ?? Number.MAX_SAFE_INTEGER)
}

/**
 * The original album among the releases carrying one recording. Pass only
 * tracks already confirmed to be the same recording (same ISRC) -- this
 * never matches by title, which is what sent Playboi Carti "AHH YEA" to
 * the unrelated self-titled album.
 */
export function pickOriginalAlbum(versions: CatalogTrack[]): CatalogAlbum | null {
  const albums = new Map<string, CatalogAlbum>()
  for (const v of versions) {
    if (!v.album || EXCLUDED.test(v.album.title) || EXCLUDED.test(v.title)) continue
    albums.set(`${v.album.provider}:${v.album.id}`, v.album)
  }
  return [...albums.values()].sort(compare)[0] ?? null
}
