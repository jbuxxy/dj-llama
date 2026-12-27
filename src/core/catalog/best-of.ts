import { normalize, stripTrailingParenthetical } from '@/core/targets/playlist-match'
import { albumTitleKey } from './album-title'

// Which of an artist's best-of albums to suggest. Titles alone don't say
// ("Diamonds", "#1's", and there are dozens of "Greatest Hits"), so each
// album is judged by how many of the artist's popular songs are on it.

export type BestOfAlbum<A> = {
  album: A
  title: string
  releaseDate?: string
  /** Song titles, in order. */
  tracks: string[]
}
export type BestOfPick<A> = {
  album: A
  /** Songs on it, counted from the tracklist. */
  songs: number
  /** How many of the `of` most popular songs it has. */
  hits: number
  of: number
  /** The popular songs it lacks, most popular first. */
  missing: string[]
}

const TOP = 20
const MIN_SONGS = 10
const MIN_HITS = 5
const MIN_COVERAGE = 0.25
/** Songs an album can have before length counts against it. */
const FREE_LENGTH = 20

export const BEST_OF_TITLE =
  /\b(greatest hits|best of|the very best|essentials?|anthology|collection|collected|gold|definitive|number ones|hits|singles|ultimate|platinum|retrospective)\b/i
const ALTERNATE =
  /\b(live|unplugged|in concert|remix(es|ed)?|karaoke|instrumentals?|demos?|tribute|videos?|commentary|a cappella|sped up|slowed)\b/i
// "Holiday" alone is a Green Day song, a Madonna song and Billie Holiday.
const SEASONAL =
  /\b(christmas(time|es)?|x-?mas|santa|holidays|(happy|merry) holiday|holiday (songs?|albums?|collection|season|wishes|cheer|spirit|party|favou?rites|hits|classics)|noel|sleigh|jingle|winter wonderland|drummer boy|silent night|let it snow|carols?|navidad|mistletoe|rudolph|frosty)\b/i
const CAROL =
  /\b(joy to the world|holy night|deck the halls?|away in a manger|feliz navidad|little town of bethlehem|come all ye faithful|merry gentlemen|herald angels|first nowell|what child is this|do you hear what i hear|baby it'?s cold outside|chestnuts roasting|merry little|silver bells|ave maria|auld lang syne)\b/i

const isHolidaySong = (title: string) => SEASONAL.test(title) || CAROL.test(title)

export const isSeasonalTitle = (title: string) => SEASONAL.test(title)
/** Not a best-of whatever its songs: another take on them, a holiday album or a soundtrack. */
export const isNotBestOf = (title: string) =>
  ALTERNATE.test(title) || SEASONAL.test(title) || /\b(soundtrack|motion picture)\b/i.test(title)

/** When artist pages suggest a holiday album: mid-November to New Year's Eve. */
export function isHolidaySeason(now: Date): boolean {
  const day = (now.getMonth() + 1) * 100 + now.getDate()
  return day >= 1115 && day <= 1231
}
const LIVE_SONG = /(?:[([]|\s[-–—]\s)[^)\]]*\blive\b/i

/**
 * The popular songs that say what an artist is known for: not the Christmas
 * songs that fill the list every December, nor someone else's song they
 * guest on. An artist with little else keeps them.
 */
export function signatureSongs<T extends { title: string; album?: { title: string } }>(
  songs: T[],
  artistName: string,
): T[] {
  const me = normalize(artistName)
  const guest = (t: string) =>
    !!me &&
    normalize(t.match(/[([](?:feat\.?|ft\.?|featuring|with)\s+([^)\]]+)/i)?.[1] ?? '').includes(me)
  const own = songs.filter(
    (s) => !isHolidaySong(s.title) && !SEASONAL.test(s.album?.title ?? '') && !guest(s.title),
  )
  return new Set(own.map((s) => songKey(s.title))).size >= MIN_HITS ? own : songs
}

/** One song under all its masters: "Radio Ga Ga (Remastered 2011)" is "Radio Ga Ga". */
export function songKey(title: string): string {
  const bare = title.replace(/\s+[-–—]\s+.*$/, '') || title
  return normalize(stripTrailingParenthetical(stripTrailingParenthetical(bare)))
}

export function rankBestOf<A>(
  topSongs: string[],
  albums: BestOfAlbum<A>[],
  today = new Date().toISOString().slice(0, 10),
): BestOfPick<A>[] {
  const top = new Map<string, string>()
  for (const t of topSongs) {
    const key = songKey(t)
    if (key && !top.has(key)) top.set(key, t)
  }
  const ranked = [...top.keys()]
  const leading = ranked.slice(0, TOP)
  const weight = (i: number) => 1 / (1 + i / 10)
  const all = ranked.reduce((n, _, i) => n + weight(i), 0)
  if (all === 0) return []

  const rows = albums
    .filter((a) => !a.releaseDate || a.releaseDate <= today)
    .map((a) => ({ a, key: albumTitleKey(a.title), songs: new Set(a.tracks.map(songKey)) }))
    .sort((x, y) => (x.a.releaseDate ?? '9999').localeCompare(y.a.releaseDate ?? '9999'))

  // Where each song first came out, best-ofs aside.
  const origin = new Map<string, string>()
  for (const r of rows) {
    if (BEST_OF_TITLE.test(r.a.title) || isNotBestOf(r.a.title)) continue
    for (const s of r.songs) if (!origin.has(s)) origin.set(s, r.key)
  }
  // Mostly songs gathered from several earlier albums. A deluxe reissue
  // draws on just the one.
  const gathered = (r: (typeof rows)[number]) => {
    const from = [...r.songs]
      .map((s) => origin.get(s))
      .filter((o): o is string => !!o && o !== r.key)
    return from.length >= r.songs.size * 0.7 && new Set(from).size >= 3
  }

  const best = new Map<string, { pick: BestOfPick<A>; score: number; date: string }>()
  for (const r of rows) {
    if (r.songs.size < MIN_SONGS || isNotBestOf(r.a.title)) continue
    // A concert whose title doesn't say so.
    if (r.a.tracks.filter((t) => LIVE_SONG.test(t)).length * 2 > r.a.tracks.length) continue
    if (!BEST_OF_TITLE.test(r.a.title) && !gathered(r)) continue
    const hits = leading.filter((k) => r.songs.has(k)).length
    const coverage = ranked.reduce((n, k, i) => n + (r.songs.has(k) ? weight(i) : 0), 0) / all
    if (hits < MIN_HITS || coverage < MIN_COVERAGE) continue
    const songs = r.a.tracks.length
    const score = coverage / (1 + Math.max(0, songs - FREE_LENGTH) / 100)
    const prev = best.get(r.key)
    // Rows run oldest first, so an equal newer one takes over.
    if (prev && prev.score > score) continue
    best.set(r.key, {
      score,
      date: r.a.releaseDate ?? '',
      pick: {
        album: r.a.album,
        songs,
        hits,
        of: leading.length,
        missing: leading.filter((k) => !r.songs.has(k)).map((k) => top.get(k) as string),
      },
    })
  }
  return [...best.values()]
    .sort((x, y) => y.score - x.score || y.date.localeCompare(x.date))
    .map((b) => b.pick)
}

const MIN_SEASONAL_SONGS = 5

/**
 * The artist's holiday album to suggest: the one with most of their popular
 * holiday songs, then a full album over an EP, then the newest.
 */
export function pickSeasonal<A>(
  topSongs: string[],
  albums: BestOfAlbum<A>[],
  today = new Date().toISOString().slice(0, 10),
): { album: A; songs: number } | null {
  const popular = [...new Set(topSongs.filter(isHolidaySong).map(songKey))]
  const rated = albums
    .filter(
      (a) =>
        a.tracks.length >= MIN_SEASONAL_SONGS &&
        (!a.releaseDate || a.releaseDate <= today) &&
        !ALTERNATE.test(a.title) &&
        a.tracks.filter((t) => LIVE_SONG.test(t)).length * 2 <= a.tracks.length &&
        // "Wrapped in Red" only shows it in its songs.
        (SEASONAL.test(a.title) || a.tracks.filter(isHolidaySong).length * 2 >= a.tracks.length),
    )
    .map((a) => {
      const songs = new Set(a.tracks.map(songKey))
      const hits = popular.reduce((n, k, i) => n + (songs.has(k) ? 1 / (1 + i / 10) : 0), 0)
      return {
        a,
        score: hits / (1 + Math.max(0, a.tracks.length - FREE_LENGTH) / 100),
        full: Number(a.tracks.length >= MIN_SONGS),
      }
    })
    .sort(
      (x, y) =>
        y.score - x.score ||
        y.full - x.full ||
        (y.a.releaseDate ?? '').localeCompare(x.a.releaseDate ?? ''),
    )
  const best = rated[0]?.a
  return best ? { album: best.album, songs: best.tracks.length } : null
}
