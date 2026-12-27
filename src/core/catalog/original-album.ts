import { normalize } from '@/core/targets/playlist-match'
import { splitArtists } from './match'
import type { CatalogAlbum, CatalogTrack } from './types'

// Which album did this recording *originally* come out on? Fed every
// release a provider lists for one ISRC (see CatalogProvider.byIsrc +
// searchTrack), it picks the one a person would call "the album":
//
// 1. Never a DJ mix, karaoke, or live album.
// 2. A real artist album/EP beats a soundtrack, which beats a single, and
//    all beat a compilation. A soundtrack the song itself names ("The Raven I
//    (From The Hunger Games)") counts as its real album --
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

const SOUNDTRACK =
  /\b(soundtrack|motion picture|original score|cast recording|music from|songs from|from the (film|movie|series|musical))\b/i
const isSingle = (a: CatalogAlbum) => !!a.isSingle || SINGLE_SUFFIX.test(a.title)
const isSoundtrack = (a: CatalogAlbum) =>
  !isSingle(a) &&
  (!!a.isSoundtrack || (SOUNDTRACK.test(a.title) && !ARTIST_COMPILATION.test(a.title)))

export function albumTier(album: CatalogAlbum): AlbumTier {
  if (isSoundtrack(album)) return 0
  if (album.isCompilation || ARTIST_COMPILATION.test(album.title)) return 2
  if (album.isSingle || SINGLE_SUFFIX.test(album.title)) return 1
  return 0
}

/** A cast's own album, however many of them sing: by its title, or by who it is credited to. */
const CAST = /\b(cast (recording|album)|(broadway|london|original|studio) cast)\b/i
const CAST_CREDIT = /\bcast\b/i

/**
 * A soundtrack by many artists, whoever the catalog credits it to: Apple
 * bills "The Ballad of Songbirds & Snakes" to its three biggest names. One
 * artist with more than half the songs still counts as that artist's album,
 * and a cast ("KPop Demon Hunters Cast") keeps its own name.
 */
export function isVariousArtistsSoundtrack(
  album: CatalogAlbum,
  tracks: Array<{ artistName?: string }>,
): boolean {
  if (!isSoundtrack(album) || CAST.test(album.title) || CAST_CREDIT.test(album.artistName)) {
    return false
  }
  const songs = new Map<string, number>()
  for (const t of tracks) {
    const lead = normalize(splitArtists(t.artistName ?? album.artistName)[0] ?? '')
    if (lead) songs.set(lead, (songs.get(lead) ?? 0) + 1)
  }
  return songs.size >= 4 && Math.max(...songs.values()) * 2 <= tracks.length
}

/** Order of preference: tiers, with a various-artists soundtrack just behind real albums. */
const rank = (a: CatalogAlbum) =>
  a.isCompilation && !a.isSoundtrack && isSoundtrack(a) ? 0.5 : albumTier(a)

/** Films and shows a song says it is from: "Song (From The Hunger Games)". */
function namedSources(versions: CatalogTrack[]): string[] {
  const names = new Set<string>()
  for (const t of versions.flatMap((v) => [v.title, v.album?.title ?? ''])) {
    const from = t.match(/[([]from\s+([^)\]]+)[)\]]/i)?.[1]
    const name = from && normalize(from.replace(/["“”']/g, '').replace(/\s+soundtrack$/i, ''))
    if (name && name.length >= 4) names.add(name)
  }
  return [...names]
}

function dateKey(album: CatalogAlbum): string {
  // Unknown dates sort last; a bare year sorts as Jan 1 of that year.
  const d = album.releaseDate
  if (!d) return '9999-99-99'
  return d.length === 4 ? `${d}-01-01` : d
}

function compare(a: CatalogAlbum, b: CatalogAlbum): number {
  const tier = rank(a) - rank(b)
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
  const sources = namedSources(versions)
  for (const v of versions) {
    if (!v.album || EXCLUDED.test(v.album.title) || EXCLUDED.test(v.title)) continue
    const title = ` ${normalize(v.album.title)} `
    const own = !isSingle(v.album) && sources.some((s) => title.includes(` ${s} `))
    albums.set(
      `${v.album.provider}:${v.album.id}`,
      own ? { ...v.album, isSoundtrack: true } : v.album,
    )
  }
  return [...albums.values()].sort(compare)[0] ?? null
}
