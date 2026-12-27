import {
  type BridgeAlbum,
  type BridgeAlbumHit,
  type BridgeSong,
  bridge,
} from '@/core/acquire/sources/youtube'
import { fetchCatalog, getDeveloperToken } from '@/core/clients/apple-music'
import { normalize } from '@/core/targets/playlist-match'
import { albumTitleKey, titleVariants } from './album-title'
import {
  BEST_OF_TITLE,
  type BestOfAlbum,
  type BestOfPick,
  isHolidaySeason,
  isNotBestOf,
  isSeasonalTitle,
  pickSeasonal,
  rankBestOf,
  signatureSongs,
  songKey,
} from './best-of'
import { parseCatalogId } from './ids'
import { artistCreditMatches } from './match'
import { deezerGet } from './providers/deezer'

// Browsing the music catalog for people: Search & Request, artist pages
// (discography) and album pages. Apple Music answers first -- the most
// accurate catalog in the 2026-12-01 comparison, with original release
// dates and UPCs -- and Deezer's free public API stands in when Apple has
// nothing or is unreachable. Ids carry their provider ("apple:123",
// "deezer:456") so a page or a request always knows where to look.

export type ReleaseKind = 'album' | 'ep' | 'single' | 'compilation' | 'live'

export type BrowseArtist = {
  id: string
  name: string
  genres: string[]
  imageUrl?: string
}

export type BrowseAlbum = {
  id: string
  title: string
  artistName: string
  artistId?: string
  releaseDate?: string
  kind: ReleaseKind
  trackCount?: number
  coverUrl?: string
  upc?: string
}

export type BrowseTrack = {
  id: string
  title: string
  artistName: string
  isrc?: string
  durationMs?: number
  trackNumber?: number
  discNumber?: number
  album?: BrowseAlbum
}

const STOREFRONT = 'us'

export { parseCatalogId }

// Apple appends the release type to EP and single titles.
const cleanTitle = (t: string) => t.replace(/\s+-\s+(EP|Single)$/i, '')
const LIVE = /\((?:[^)]*\s)?live(?:\s[^)]*)?\)|\blive (?:at|from|in)\b|\bunplugged\b/i

function kindOf(title: string, flags: { compilation?: boolean; single?: boolean }): ReleaseKind {
  if (flags.compilation) return 'compilation'
  if (/\s-\sEP$/i.test(title)) return 'ep'
  if (flags.single || /\s-\sSingle$/i.test(title)) return 'single'
  if (LIVE.test(title)) return 'live'
  return 'album'
}

// --- Apple Music -----------------------------------------------------------

type AmpArtwork = { url?: string }
type AmpArtist = {
  id: string
  attributes?: { name: string; genreNames?: string[]; artwork?: AmpArtwork }
}
type AmpAlbum = {
  id: string
  attributes?: {
    name: string
    artistName: string
    releaseDate?: string
    upc?: string
    isCompilation?: boolean
    isSingle?: boolean
    trackCount?: number
    artwork?: AmpArtwork
  }
  relationships?: { artists?: { data?: AmpArtist[] }; tracks?: { data?: AmpSong[]; next?: string } }
}
type AmpSong = {
  id: string
  attributes?: {
    name: string
    artistName: string
    albumName?: string
    isrc?: string
    durationInMillis?: number
    trackNumber?: number
    discNumber?: number
    url?: string
    artwork?: AmpArtwork
  }
}

const art = (a?: AmpArtwork, size = 600) =>
  a?.url?.replace('{w}', String(size)).replace('{h}', String(size))

const apple = async <T>(path: string) =>
  fetchCatalog<T>(`/v1/catalog/${STOREFRONT}${path}`, await getDeveloperToken())

/** Every page of a list, up to `max`. */
async function applePages<T>(path: string, max: number): Promise<T[]> {
  const out: T[] = []
  let next: string | undefined = path
  for (let page = 0; next && page < max; page++) {
    const r: { data?: T[]; next?: string } = await apple(next)
    out.push(...(r.data ?? []))
    next = r.next?.replace(/^\/v1\/catalog\/[a-z]+/, '')
  }
  return out
}

function appleArtist(a: AmpArtist): BrowseArtist {
  return {
    id: `apple:${a.id}`,
    name: a.attributes?.name ?? '',
    // Apple tags every artist with the catch-all "Music" as well.
    genres: (a.attributes?.genreNames ?? []).filter((g) => g !== 'Music'),
    imageUrl: art(a.attributes?.artwork),
  }
}

function appleAlbum(a: AmpAlbum): BrowseAlbum {
  const at = a.attributes
  const name = at?.name ?? ''
  const artist = a.relationships?.artists?.data?.[0]
  return {
    id: `apple:${a.id}`,
    title: cleanTitle(name),
    artistName: at?.artistName ?? '',
    artistId: artist ? `apple:${artist.id}` : undefined,
    releaseDate: at?.releaseDate,
    kind: kindOf(name, { compilation: at?.isCompilation, single: at?.isSingle }),
    trackCount: at?.trackCount,
    coverUrl: art(at?.artwork),
    upc: at?.upc,
  }
}

function appleTrack(s: AmpSong, album?: BrowseAlbum): BrowseTrack {
  const at = s.attributes
  const albumId = s.attributes?.url?.match(/\/album\/[^/]+\/(\d+)/)?.[1]
  return {
    id: `apple:${s.id}`,
    title: at?.name ?? '',
    artistName: at?.artistName ?? '',
    isrc: at?.isrc,
    durationMs: at?.durationInMillis,
    trackNumber: at?.trackNumber,
    discNumber: at?.discNumber,
    album:
      album ??
      (albumId
        ? {
            id: `apple:${albumId}`,
            title: cleanTitle(at?.albumName ?? ''),
            artistName: at?.artistName ?? '',
            kind: kindOf(at?.albumName ?? '', {}),
            coverUrl: art(at?.artwork),
          }
        : undefined),
  }
}

// --- Deezer ------------------------------------------------------------------

type DzArtist = { id: number; name: string; picture_xl?: string; picture_big?: string }
type DzAlbum = {
  id: number
  title: string
  record_type?: string
  release_date?: string
  cover_xl?: string
  cover_big?: string
  nb_tracks?: number
  upc?: string
  artist?: DzArtist
  genres?: { data?: Array<{ name: string }> }
  tracks?: { data?: DzTrack[] }
}
type DzTrack = {
  id: number
  title: string
  isrc?: string
  duration?: number
  track_position?: number
  disk_number?: number
  artist?: DzArtist
  album?: DzAlbum
}

const deezer = <T>(path: string) => deezerGet<T>(path)

function deezerArtist(a: DzArtist): BrowseArtist {
  return { id: `deezer:${a.id}`, name: a.name, genres: [], imageUrl: a.picture_xl ?? a.picture_big }
}

function deezerAlbum(a: DzAlbum, artist?: DzArtist): BrowseAlbum {
  const t = (a.record_type ?? 'album').toLowerCase()
  const who = a.artist ?? artist
  return {
    id: `deezer:${a.id}`,
    title: a.title,
    artistName: who?.name ?? '',
    artistId: who ? `deezer:${who.id}` : undefined,
    releaseDate: a.release_date,
    kind:
      t === 'compile' ||
      /^(the )?hits$|\b(greatest hits|hits collection|very best|best of|collection|anthology|the essential|retrospective|definitive)\b|\b\d+ (greatest )?hits\b/i.test(
        a.title,
      )
        ? 'compilation'
        : t === 'ep'
          ? 'ep'
          : t === 'single'
            ? 'single'
            : LIVE.test(a.title)
              ? 'live'
              : 'album',
    trackCount: a.nb_tracks,
    coverUrl: a.cover_xl ?? a.cover_big,
    upc: a.upc,
  }
}

function deezerTrack(
  t: DzTrack,
  album?: BrowseAlbum,
  fallbackArtist = album?.artistName ?? '',
): BrowseTrack {
  return {
    id: `deezer:${t.id}`,
    title: t.title,
    artistName: t.artist?.name ?? fallbackArtist,
    isrc: t.isrc,
    durationMs: t.duration ? t.duration * 1000 : undefined,
    trackNumber: t.track_position,
    discNumber: t.disk_number,
    album: album ?? (t.album ? deezerAlbum(t.album, t.artist) : undefined),
  }
}

// --- Public API -------------------------------------------------------------

/** Kept for callers' signatures; the order is always Apple, Deezer, YouTube Music. */
export type BrowseOptions = Record<string, never>

type Step<T> = [name: string, run: () => Promise<T>]

/**
 * Apple Music first; Deezer, then YouTube Music, when it errors, comes back
 * empty, or is sitting out a rate-limit cooldown (fails instantly then).
 */
async function firstNonEmpty<T>(steps: Step<T>[], isEmpty: (v: T) => boolean): Promise<T> {
  let last: T | undefined
  for (const [i, [name, run]] of steps.entries()) {
    try {
      const v = await run()
      if (!isEmpty(v) || i === steps.length - 1) return v
      last = v
    } catch (err) {
      // The cooldown is logged once where it starts (clients/apple-music.ts).
      if ((err as Error).name !== 'AppleRateLimitedError') {
        console.warn(`[catalog] ${name} lookup failed:`, (err as Error).message)
      }
      if (i === steps.length - 1) throw err
    }
  }
  return last as T
}

const ytAlbumHit = (a: BridgeAlbumHit): BrowseAlbum => ({
  id: `youtube:${a.browseId}`,
  title: a.title,
  artistName: a.artists.join(', '),
  releaseDate: a.year ?? undefined,
  kind:
    (a.type ?? '').toLowerCase() === 'single'
      ? 'single'
      : (a.type ?? '').toLowerCase() === 'ep'
        ? 'ep'
        : LIVE.test(a.title)
          ? 'live'
          : 'album',
  coverUrl: (a as { coverUrl?: string }).coverUrl,
})

type SearchResult = { artists: BrowseArtist[]; albums: BrowseAlbum[] }

/** One search step per service, Apple Music first. */
function searchSteps(term: string): Step<SearchResult>[] {
  const q = encodeURIComponent(term)
  return [
    [
      'Apple Music',
      async () => {
        const res = await apple<{
          results?: { artists?: { data?: AmpArtist[] }; albums?: { data?: AmpAlbum[] } }
        }>(`/search?types=artists,albums&limit=25&term=${q}`)
        return {
          artists: (res.results?.artists?.data ?? []).map(appleArtist),
          albums: (res.results?.albums?.data ?? []).map(appleAlbum),
        }
      },
    ],
    [
      'Deezer',
      async () => {
        const [ar, al] = await Promise.all([
          deezer<{ data?: DzArtist[] }>(`/search/artist?limit=20&q=${q}`),
          deezer<{ data?: DzAlbum[] }>(`/search/album?limit=25&q=${q}`),
        ])
        return {
          artists: (ar.data ?? []).map(deezerArtist),
          albums: (al.data ?? []).map((a) => deezerAlbum(a)),
        }
      },
    ],
    // Albums only: the bridge has no artist search.
    [
      'YouTube Music',
      async () => {
        const res = await bridge<{ albums?: BridgeAlbumHit[] }>([
          'search',
          term,
          '--kind',
          'albums',
          '--limit',
          '20',
        ])
        return { artists: [], albums: (res.albums ?? []).map(ytAlbumHit) }
      },
    ],
  ]
}

export async function searchCatalog(term: string, _opts?: BrowseOptions): Promise<SearchResult> {
  return firstNonEmpty<SearchResult>(
    searchSteps(term),
    (v) => v.artists.length === 0 && v.albums.length === 0,
  )
}

export async function searchSongs(term: string): Promise<BrowseTrack[]> {
  const q = encodeURIComponent(term)
  return firstNonEmpty<BrowseTrack[]>(
    [
      [
        'Apple Music',
        async () => {
          const res = await apple<{ results?: { songs?: { data?: AmpSong[] } } }>(
            `/search?types=songs&limit=25&term=${q}`,
          )
          const songs = res.results?.songs?.data ?? []
          // Song results don't say whether their album is a compilation or a
          // single; fetch those albums so the right one can be preferred.
          const ids = [
            ...new Set(
              songs
                .map((s) => s.attributes?.url?.match(/\/album\/[^/]+\/(\d+)/)?.[1])
                .filter((x): x is string => !!x),
            ),
          ]
          const albums = new Map<string, BrowseAlbum>()
          if (ids.length > 0) {
            const res2 = await apple<{ data?: AmpAlbum[] }>(
              `/albums?ids=${ids.slice(0, 100).join(',')}`,
            )
            for (const a of res2.data ?? []) albums.set(`apple:${a.id}`, appleAlbum(a))
          }
          return songs.map((s) => {
            const t = appleTrack(s)
            return t.album ? { ...t, album: albums.get(t.album.id) ?? t.album } : t
          })
        },
      ],
      [
        'Deezer',
        async () => {
          const res = await deezer<{ data?: DzTrack[] }>(`/search/track?limit=25&q=${q}`)
          return (res.data ?? []).map((t) => deezerTrack(t))
        },
      ],
      [
        'YouTube Music',
        async () => {
          const res = await bridge<{ songs?: BridgeSong[] }>([
            'search',
            term,
            '--kind',
            'songs',
            '--limit',
            '20',
          ])
          return (res.songs ?? []).map((t) => ({
            id: `youtube:${t.videoId}`,
            title: t.title,
            artistName: t.artists.join(', '),
            durationMs: t.durationSeconds ? t.durationSeconds * 1000 : undefined,
            album: t.albumId
              ? {
                  id: `youtube:${t.albumId}`,
                  title: t.albumTitle ?? '',
                  artistName: t.artists.join(', '),
                  kind: 'album' as const,
                  coverUrl: t.coverUrl ?? undefined,
                }
              : undefined,
          }))
        },
      ],
    ],
    (v) => v.length === 0,
  )
}

/** An artist and their releases, newest first. */
export async function getArtist(
  id: string,
): Promise<{ artist: BrowseArtist; albums: BrowseAlbum[] } | null> {
  const parsed = parseCatalogId(id)
  if (!parsed) return null
  const [provider, raw] = parsed
  // YouTube Music artists (no discography in the bridge) aren't browsable.
  if (provider === 'youtube') return null
  if (provider === 'apple') {
    const res = await apple<{ data?: AmpArtist[] }>(`/artists/${raw}`)
    const a = res.data?.[0]
    if (!a) return null
    const albums = (await applePages<AmpAlbum>(`/artists/${raw}/albums?limit=100`, 5)).map(
      appleAlbum,
    )
    return { artist: appleArtist(a), albums: sortNewest(dedupeEditions(albums)) }
  }
  const a = await deezer<DzArtist>(`/artist/${raw}`)
  const res = await deezer<{ data?: DzAlbum[] }>(`/artist/${raw}/albums?limit=200`)
  return {
    artist: deezerArtist(a),
    albums: sortNewest(dedupeEditions((res.data ?? []).map((x) => deezerAlbum(x, a)))),
  }
}

/** An album with its tracklist. */
export async function getAlbum(
  id: string,
): Promise<{ album: BrowseAlbum; tracks: BrowseTrack[] } | null> {
  const parsed = parseCatalogId(id)
  if (!parsed) return null
  const [provider, raw] = parsed
  if (provider === 'apple') {
    const res = await apple<{ data?: AmpAlbum[] }>(`/albums/${raw}?include=artists,tracks`)
    const a = res.data?.[0]
    if (!a) return null
    const album = appleAlbum(a)
    return { album, tracks: (a.relationships?.tracks?.data ?? []).map((s) => appleTrack(s, album)) }
  }
  if (provider === 'youtube') {
    const a = await bridge<BridgeAlbum>(['album', raw])
    const album: BrowseAlbum = {
      id,
      title: a.title,
      artistName: a.artists.join(', '),
      releaseDate: a.year ?? undefined,
      kind: LIVE.test(a.title) ? 'live' : 'album',
      trackCount: a.tracks.length,
      coverUrl: a.coverUrl ?? undefined,
    }
    return {
      album,
      tracks: a.tracks.map((t, i) => ({
        id: `youtube:${t.videoId}`,
        title: t.title,
        artistName: t.artists.join(', ') || album.artistName,
        durationMs: t.durationSeconds ? t.durationSeconds * 1000 : undefined,
        trackNumber: t.trackNumber ?? i + 1,
        album,
      })),
    }
  }
  const a = await deezer<DzAlbum>(`/album/${raw}`)
  const album = deezerAlbum(a)
  return {
    album,
    tracks: (a.tracks?.data ?? []).map((t, i) => ({
      ...deezerTrack(t, album),
      trackNumber: t.track_position ?? i + 1,
    })),
  }
}

/**
 * The catalog artist with exactly this name (pages linked from places that
 * only know a name or a MusicBrainz id, like Discover picks).
 */
export async function findArtistByName(
  name: string,
  _opts?: BrowseOptions,
): Promise<BrowseArtist | null> {
  const want = normalize(name)
  const { artists } = await searchCatalog(name)
  return artists.find((a) => normalize(a.name) === want) ?? null
}

/** One album by artist and title (requests made before catalog ids). */
const VARIANT =
  /\b(remix(es|ed)?|live|acoustic|instrumentals?|karaoke|a cappella|sped up|slowed|demos?|commentary)\b/i

export async function findAlbum(
  artistName: string,
  title: string,
  _opts?: BrowseOptions,
): Promise<BrowseAlbum | null> {
  // Every service in turn, not just the first that answers: Apple nearly
  // always returns *something* for "artist title", which used to hide a
  // match Deezer or YouTube Music had.
  for (const variant of titleVariants(title, artistName)) {
    for (const [name, run] of searchSteps(`${artistName} ${variant}`)) {
      let albums: BrowseAlbum[]
      try {
        albums = (await run()).albums
      } catch (err) {
        if ((err as Error).name !== 'AppleRateLimitedError') {
          console.warn(`[catalog] ${name} lookup failed:`, (err as Error).message)
        }
        continue
      }
      const hit = matchAlbum(albums, artistName, variant, title)
      if (hit) return hit
    }
  }
  return null
}

function matchAlbum(
  albums: BrowseAlbum[],
  artistName: string,
  title: string,
  original: string,
): BrowseAlbum | null {
  const t = albumTitleKey(title)
  const byArtist = albums.filter((x) => artistCreditMatches(x.artistName, artistName))
  return (
    byArtist.find((x) => albumTitleKey(x.title) === t) ??
    // "Title (Deluxe Edition)" is the same record; "Title (Remixes)",
    // "(Live)", "(Acoustic)"... are not.
    byArtist.find((x) => {
      const k = albumTitleKey(x.title)
      return k.startsWith(`${t} `) && !VARIANT.test(k.slice(t.length))
    }) ??
    // Soundtracks and cast albums are often credited to Various Artists:
    // only the full title counts there ("The Princess and the Frog" is not
    // "The Princess and the Frog: Tiana and Her Princess Friends").
    albums.find(
      (x) =>
        /^various artists$/i.test(x.artistName) &&
        albumTitleKey(x.title) === albumTitleKey(original),
    ) ??
    null
  )
}

const sortNewest = (albums: BrowseAlbum[]) =>
  albums.sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))

// Catalogs list clean/explicit and regional editions side by side; keep one
// per title and type (the one with more tracks).
function dedupeEditions(albums: BrowseAlbum[]): BrowseAlbum[] {
  const best = new Map<string, BrowseAlbum>()
  for (const a of albums) {
    const key = `${a.kind}::${normalize(a.title)}`
    const prev = best.get(key)
    if (!prev || (a.trackCount ?? 0) > (prev.trackCount ?? 0)) best.set(key, a)
  }
  return [...best.values()]
}

/**
 * An artist's most popular songs: Apple Music's top songs, Deezer's while
 * Apple can't answer. How an AI artist pick that named no song gets one.
 */
export async function artistTopSongs(name: string, limit = 3): Promise<BrowseTrack[]> {
  // One fetch size for every caller, so they share a cache entry.
  return (await artistTopSongsUncut(name)).slice(0, limit)
}

const TOP_SONGS_FETCHED = 10

async function artistTopSongsUncut(name: string): Promise<BrowseTrack[]> {
  const artist = await findArtistByName(name).catch(() => null)
  const [provider, id] = (artist && parseCatalogId(artist.id)) ?? []
  const steps: Step<BrowseTrack[]>[] = []
  if (provider === 'apple') {
    steps.push([
      'Apple Music',
      async () =>
        (
          (
            await apple<{ data?: AmpSong[] }>(
              `/artists/${id}/view/top-songs?limit=${TOP_SONGS_FETCHED}`,
            )
          ).data ?? []
        ).map((s) => appleTrack(s)),
    ])
  }
  steps.push([
    'Deezer',
    async () => {
      const want = normalize(name)
      const dzId =
        provider === 'deezer'
          ? id
          : (
              await deezer<{ data?: DzArtist[] }>(
                `/search/artist?limit=20&q=${encodeURIComponent(name)}`,
              )
            ).data?.find((a) => normalize(a.name) === want)?.id
      if (!dzId) return []
      const top = await deezer<{ data?: DzTrack[] }>(
        `/artist/${dzId}/top?limit=${TOP_SONGS_FETCHED}`,
      )
      return (top.data ?? []).map((t) => deezerTrack(t, undefined, name))
    },
  ])
  return firstNonEmpty(steps, (v) => v.length === 0)
}

// Fewer songs than this is a single or an EP: no use as a best-of, or for
// telling where a song first came out.
const BEST_OF_MIN_SONGS = 7
const DEEZER_BEST_OF_LOOKUPS = 25

const SEASONAL_MIN_SONGS = 5
/** Popular songs the best-ofs are judged by. */
const BEST_OF_TOP_SONGS = 35
const DEEZER_SEASONAL_LOOKUPS = 5

/**
 * An artist's best-of albums, best first, and their most popular songs. Around
 * the holidays, their holiday album too.
 */
export async function getBestOf(
  id: string,
  now = new Date(),
): Promise<{
  albums: BestOfPick<BrowseAlbum>[]
  topSongs: BrowseTrack[]
  seasonal: { album: BrowseAlbum; songs: number } | null
} | null> {
  const parsed = parseCatalogId(id)
  if (!parsed || parsed[0] === 'youtube') return null
  const [provider, raw] = parsed
  const season = isHolidaySeason(now)
  const { name, songs, albums } =
    provider === 'apple' ? await appleBestOfData(raw, season) : await deezerBestOfData(raw, season)
  const seen = new Set<string>()
  const topSongs = signatureSongs(songs, name)
    .filter((s) => {
      const key = songKey(s.title)
      return !!key && !seen.has(key) && !!seen.add(key)
    })
    .slice(0, BEST_OF_TOP_SONGS)
  return {
    albums: rankBestOf(
      topSongs.map((s) => s.title),
      albums,
    ),
    topSongs,
    seasonal: season
      ? pickSeasonal(
          songs.map((t) => t.title),
          albums,
        )
      : null,
  }
}

type BestOfData = { name: string; songs: BrowseTrack[]; albums: BestOfAlbum<BrowseAlbum>[] }
const bestOfAlbum = (album: BrowseAlbum, tracks: string[]): BestOfAlbum<BrowseAlbum> => ({
  album,
  title: album.title,
  releaseDate: album.releaseDate,
  tracks,
})

async function appleBestOfData(raw: string, season: boolean): Promise<BestOfData> {
  const [artist, songs, every] = await Promise.all([
    apple<{ data?: AmpArtist[] }>(`/artists/${raw}`),
    // Holiday songs crowd the list in season: read on for the usual hits.
    applePages<AmpSong>(`/artists/${raw}/view/top-songs?limit=25`, season ? 5 : 2),
    applePages<AmpAlbum>(`/artists/${raw}/albums?limit=100`, 5),
  ])
  const ids = every
    .filter((a) => {
      const { name = '', trackCount = 0, isSingle } = a.attributes ?? {}
      if (isSingle) return false
      if (isSeasonalTitle(name)) return season && trackCount >= SEASONAL_MIN_SONGS
      return trackCount >= BEST_OF_MIN_SONGS && !isNotBestOf(name)
    })
    .map((a) => a.id)
  const albums: BestOfData['albums'] = []
  for (let i = 0; i < ids.length; i += 25) {
    const batch = ids.slice(i, i + 25).join(',')
    const res = await apple<{ data?: AmpAlbum[] }>(
      `/albums?ids=${batch}&include=tracks&fields[songs]=name`,
    )
    for (const a of res.data ?? []) {
      const list = a.relationships?.tracks
      const tracks = [...(list?.data ?? [])]
      if (list?.next) {
        tracks.push(
          ...(await applePages<AmpSong>(list.next.replace(/^\/v1\/catalog\/[a-z]+/, ''), 3)),
        )
      }
      albums.push(
        bestOfAlbum(
          appleAlbum(a),
          tracks.map((t) => t.attributes?.name ?? ''),
        ),
      )
    }
  }
  const name = artist.data?.[0]?.attributes?.name ?? ''
  return { name, songs: songs.map((s) => appleTrack(s)), albums }
}

/** Deezer gives tracklists one album at a time: only the likeliest are read. */
async function deezerBestOfData(raw: string, season: boolean): Promise<BestOfData> {
  const [artist, top, list] = await Promise.all([
    deezer<DzArtist>(`/artist/${raw}`),
    deezer<{ data?: DzTrack[] }>(`/artist/${raw}/top?limit=50`),
    deezer<{ data?: DzAlbum[] }>(`/artist/${raw}/albums?limit=200`),
  ])
  const likely = (a: DzAlbum) =>
    a.record_type === 'compile' || BEST_OF_TITLE.test(a.title) ? 0 : 1
  const chosen = (list.data ?? [])
    .filter((a) => a.record_type !== 'single' && !isNotBestOf(a.title))
    .sort((a, b) => likely(a) - likely(b))
    .slice(0, DEEZER_BEST_OF_LOOKUPS)
  if (season) {
    chosen.push(
      ...(list.data ?? [])
        .filter((a) => a.record_type !== 'single' && isSeasonalTitle(a.title))
        .slice(0, DEEZER_SEASONAL_LOOKUPS),
    )
  }
  const albums: BestOfData['albums'] = []
  for (const a of chosen) {
    const res = await deezer<{ data?: DzTrack[] }>(`/album/${a.id}/tracks?limit=200`)
    const tracks = (res.data ?? []).map((t) => t.title)
    if (tracks.length >= SEASONAL_MIN_SONGS) {
      albums.push(bestOfAlbum(deezerAlbum(a, artist), tracks))
    }
  }
  return {
    name: artist.name,
    songs: (top.data ?? []).map((t) => deezerTrack(t, undefined, artist.name)),
    albums,
  }
}
