import {
  artistNamesMatch,
  censoredTitleMatcher,
  isAlternateVersionCandidate,
  normalize,
  stripFeaturing,
} from '@/core/targets/playlist-match'
import type { CatalogTrack } from './types'

// Deciding that a catalog result is the song the user asked for. Shared by
// every provider so "same song" means the same thing everywhere.

/** Catalogs credit collaborations as one string ("Offset & Gunna", "A, B & C"). */
export function splitArtists(credit: string): string[] {
  return credit
    .split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function artistCreditMatches(credit: string, wanted: string): boolean {
  if (artistNamesMatch(credit, wanted)) return true
  const parts = splitArtists(credit)
  return splitArtists(wanted).some((w) => parts.some((p) => artistNamesMatch(p, w)))
}

// Edition/master qualifiers that name the same song, not a different
// recording type: Apple titles Kool & The Gang's album cut "Celebration
// (Single Version)", which used to fail the title check and let a later
// greatest-hits win. Live/remix/acoustic stay distinct (isAlternateVersionCandidate).
const SAME_SONG_QUALIFIER =
  /\s*[-([]\s*(single version|album version|radio edit|single edit|original mix|mono|stereo|explicit|clean|(\d{4}\s*)?remaster(ed)?(\s*\d{4})?(\s*version)?)\s*[)\]]?\s*$/i

// Where the song appears, not a different recording: Deezer's "Hot Potato
// (From \"Toy Story Midway Mania!\")" is the playlist's "Hot Potato". Only a
// quoted source or a soundtrack/film/series one, so "(From Here to
// Eternity)"-style titles stay whole.
const FROM_QUALIFIER =
  /\s*(?:[([]\s*from\s+(?:["“'‘][^)\]]*|[^)\]]*\b(?:soundtrack|motion picture|film|movie|series|musical)\b[^)\]]*)[)\]]|\s-\s+from\s+["“'‘].*)$/i

function songTitle(value: string): string {
  let s = stripFeaturing(value)
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(SAME_SONG_QUALIFIER, '')
      .replace(FROM_QUALIFIER, '')
      .replace(SESSION_NOTE, '')
      .trim()
    if (next === s || !next) break
    s = next
  }
  // Hyphens vs spaces and brackets vs " - " suffixes are spelling, not a
  // different song: "Aku-Aku" / "Aku Aku", and Spotify's "Do You Mind -
  // Remix" / Apple's "Do You Mind (Remix)". The qualifier words themselves
  // are kept, so a remix still never matches the plain song.
  return normalize(s)
    .replace(/[()[\]]/g, ' ')
    .replace(/\s*-\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function titleMatches(candidate: string, wanted: string): boolean {
  const c = songTitle(candidate)
  const w = songTitle(wanted)
  if (c === w) return true // includes identically-censored titles ("Ni**as in Paris")
  // An apostrophe turned into a space ("I Think I ll Just Stay Here And
  // Drink") or dropped between words: the same letters, spaced differently.
  if (c.replace(/\s/g, '') === w.replace(/\s/g, '')) return true
  const censored = censoredTitleMatcher(wanted)
  return censored ? censored(c) || censored(stripFeaturing(candidate)) : false
}

const words = (s: string) =>
  normalize(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w.replace(/([xsz])es$|s$/, '$1'))

/**
 * titleMatches for songs on a known album, ignoring a trailing label the
 * album's own title already carries: "Accordian (Instrumental)" is
 * "Accordian" on "Madvillainy Instrumentals", and "Cold Turkey" is "Cold
 * Turkey (The Ultimate Mix)" on "... The Ultimate Mixes". On any other album
 * the label still means a different recording. Compare lengths as well before
 * trusting this with a file.
 */
export function albumTrackMatches(candidate: string, wanted: string, albumTitle: string): boolean {
  if (titleMatches(candidate, wanted)) return true
  const album = new Set(words(albumTitle))
  const plain = (title: string) => {
    let s = title
    for (;;) {
      const m = s.match(/^(.*\S)\s*(?:[([]([^()[\]]+)[)\]]|\s-\s+([^-]+))\s*$/)
      const label = words(m?.[2] ?? m?.[3] ?? '')
      if (!m?.[1] || label.length === 0 || !label.every((w) => album.has(w))) return s
      s = m[1]
    }
  }
  const [c, w] = [plain(candidate), plain(wanted)]
  return (c !== candidate || w !== wanted) && titleMatches(c, w)
}

// Same margin as the importer (core/acquire/import.ts): different masters
// drift by a few seconds, more on longer tracks (Doja Cat "Gun": 177 s on
// Apple vs 181 s in the library).
export function durationTolerance(ms: number): number {
  return Math.max(3_000, Math.round(ms * 0.025))
}

/**
 * Artist renamed or credited differently ("MARINA" vs "Marina and The
 * Diamonds"): one name is the start of the other, word-aligned. Only ever
 * used together with a matching length, never on its own.
 */
function artistPrefixMatch(credit: string, wanted: string): boolean {
  const a = normalize(credit)
  const b = normalize(wanted)
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 4 && long.startsWith(`${short} `)
}

/**
 * Every catalog result that is the requested song: same artist and title,
 * not a live/remix/karaoke version, and within 3 s of the requested length
 * when one is known. A hit is often released as several recordings (original
 * master, remaster, single edit), each with its own ISRC -- the original
 * album can sit under any of them (Def Leppard "Hysteria" vs "Hysteria
 * (Deluxe)", Kool & The Gang "Celebrate!").
 */
export function matchingRecordings(
  results: CatalogTrack[],
  wanted: { artistName: string; title: string; durationMs?: number },
): CatalogTrack[] {
  const target = wanted.durationMs
  const lengthOk = (r: CatalogTrack) =>
    target == null ||
    r.durationMs == null ||
    Math.abs(r.durationMs - target) <= durationTolerance(target)
  // Live/acoustic/karaoke versions are excluded -- unless that version is
  // exactly what was asked for ("Supalonely (made popular by BENEE)
  // [Karaoke Version]" from an imported playlist).
  //
  // The track's own title ("Kiss - Live") is decisive. An album title is
  // only a hint -- Drake's "Dark Lane Demo Tapes" is a studio mixtape, not
  // demos -- so those results are dropped only when a plain one also matched.
  const wantsAlternate = /\b(live|unplugged|acoustic|karaoke|demo)\b/i.test(wanted.title)
  const sameSong = (r: CatalogTrack) =>
    titleMatches(r.title, wanted.title) &&
    (wantsAlternate || !isAlternateVersionCandidate({ title: r.title }))
  const preferPlainAlbums = (found: CatalogTrack[]) => {
    if (wantsAlternate) return found
    const plain = found.filter(
      (r) => !isAlternateVersionCandidate({ title: r.title, album: r.album?.title }),
    )
    return plain.length > 0 ? plain : found
  }
  const strict = results.filter(
    (r) => artistCreditMatches(r.artistName, wanted.artistName) && sameSong(r) && lengthOk(r),
  )
  if (strict.length > 0 || target == null) return preferPlainAlbums(strict)
  // Renamed/differently-credited artist: accept only with a confirmed length.
  return preferPlainAlbums(
    results.filter(
      (r) =>
        r.durationMs != null &&
        artistPrefixMatch(r.artistName, wanted.artistName) &&
        sameSong(r) &&
        lengthOk(r),
    ),
  )
}

/**
 * The best catalog result for (artist, title): same artist and title, not a
 * live/remix/karaoke version, and -- when the source playlist gave a length
 * -- within 3 s of it. Null when nothing qualifies.
 */
export function pickRecording(
  results: CatalogTrack[],
  wanted: { artistName: string; title: string; durationMs?: number },
): CatalogTrack | null {
  return matchingRecordings(results, wanted)[0] ?? null
}

/**
 * Query texts to try, most specific first. A censored title ("Ni**as In
 * Paris") returns nothing from catalog search, and a "(feat. X)" credit
 * narrows results needlessly -- same fallbacks the Plex matcher uses.
 */
export function searchQueries(artistName: string, title: string): Array<[string, string]> {
  const folded = artistName.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const plain = stripFeaturing(title)
  const out: Array<[string, string]> = [[artistName, title]]
  if (plain !== title) out.push([artistName, plain])
  const clean = searchTitle(title)
  if (clean !== plain && clean !== title) out.push([folded, clean])
  if (title.includes('*')) {
    const words = plain
      .split(/\s+/)
      .filter((w) => !w.includes('*'))
      .join(' ')
    if (words) out.push([folded, words])
  } else if (folded !== artistName) {
    out.push([folded, plain])
  }
  return out
}

// Session notes that aren't part of how anyone else names the song:
// "Much Too Young - Recorded at Spotify Studios NYC".
const SESSION_NOTE =
  /\s*(?:[-([]\s*)?(?:recorded (?:live )?at|from the)\s+[^)\]]*(?:studios?|sessions?|soundtrack)[^)\]]*[)\]]?\s*$/i

/**
 * The words to search a source with: the title without featured artists,
 * edition/remaster notes, "From ..." soundtrack tags or session notes --
 * a file or catalog entry rarely carries those, and Soulseek needs every
 * searched word in the file name. Accents are folded ("JAŸ-Z" is "JAY-Z").
 */
export function searchTitle(title: string): string {
  let s = stripFeaturing(title)
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(SAME_SONG_QUALIFIER, '')
      .replace(FROM_QUALIFIER, '')
      .replace(SESSION_NOTE, '')
      .trim()
    if (next === s || !next) break
    s = next
  }
  return foldAccents(s || title)
}

export const foldAccents = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/** Key for "do I already own this song?" lookups (library_tracks.match_key). */
export function matchKeyFor(artistName: string, title: string): string {
  return `${normalize(artistName)}::${songTitle(title)}`
}
