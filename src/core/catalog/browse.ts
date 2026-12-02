import { fetchCatalog, getDeveloperToken } from '@/core/clients/apple-music'
import { normalize } from '@/core/targets/playlist-match'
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

/** "apple:123" -> ["apple", "123"]; anything else is not a catalog id. */
export function parseCatalogId(id: string): ['apple' | 'deezer', string] | null {
  const m = id.match(/^(apple|deezer):(\d+)$/)
  return m ? [m[1] as 'apple' | 'deezer', m[2] as string] : null
}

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
  relationships?: { artists?: { data?: AmpArtist[] }; tracks?: { data?: AmpSong[] } }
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

// --- Public API -------------------------------------------------------------

/**
 * Who answers first. Apple (default) for what people click: Search and the
 * artist/album pages. Deezer for background work (scans, downloads), so the
 * free Apple Music token isn't worn out.
 */
export type BrowseOptions = { prefer?: 'apple' | 'deezer' }

async function firstNonEmpty<T>(
  apple: () => Promise<T>,
  deezer: () => Promise<T>,
  isEmpty: (v: T) => boolean,
  opts?: BrowseOptions,
): Promise<T> {
  const [first, second, names] =
    opts?.prefer === 'deezer'
      ? [deezer, apple, ['Deezer', 'Apple Music']]
      : [apple, deezer, ['Apple Music', 'Deezer']]
  try {
    const v = await first()
    if (!isEmpty(v)) return v
  } catch (err) {
    console.warn(`[catalog] ${names[0]} lookup failed, trying ${names[1]}:`, (err as Error).message)
  }
  return second()
}

export async function searchCatalog(
  term: string,
  opts?: BrowseOptions,
): Promise<{ artists: BrowseArtist[]; albums: BrowseAlbum[] }> {
  const q = encodeURIComponent(term)
  return firstNonEmpty(
    async () => {
      const res = await apple<{
        results?: { artists?: { data?: AmpArtist[] }; albums?: { data?: AmpAlbum[] } }
      }>(`/search?types=artists,albums&limit=25&term=${q}`)
      return {
        artists: (res.results?.artists?.data ?? []).map(appleArtist),
        albums: (res.results?.albums?.data ?? []).map(appleAlbum),
      }
    },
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
    (v) => v.artists.length === 0 && v.albums.length === 0,
    opts,
  )
}

export async function searchSongs(term: string): Promise<BrowseTrack[]> {
  const q = encodeURIComponent(term)
  return firstNonEmpty(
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
    async () => {
      const res = await deezer<{ data?: DzTrack[] }>(`/search/track?limit=25&q=${q}`)
      return (res.data ?? []).map((t) => ({
        id: `deezer:${t.id}`,
        title: t.title,
        artistName: t.artist?.name ?? '',
        isrc: t.isrc,
        durationMs: t.duration ? t.duration * 1000 : undefined,
        album: t.album ? deezerAlbum(t.album, t.artist) : undefined,
      }))
    },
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
  if (provider === 'apple') {
    const res = await apple<{ data?: AmpArtist[] }>(`/artists/${raw}`)
    const a = res.data?.[0]
    if (!a) return null
    const albums: BrowseAlbum[] = []
    let next: string | undefined = `/artists/${raw}/albums?limit=100`
    for (let page = 0; next && page < 5; page++) {
      const r: { data?: AmpAlbum[]; next?: string } = await apple(next)
      albums.push(...(r.data ?? []).map(appleAlbum))
      next = r.next?.replace(/^\/v1\/catalog\/[a-z]+/, '')
    }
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
  const a = await deezer<DzAlbum>(`/album/${raw}`)
  const album = deezerAlbum(a)
  return {
    album,
    tracks: (a.tracks?.data ?? []).map((t, i) => ({
      id: `deezer:${t.id}`,
      title: t.title,
      artistName: t.artist?.name ?? album.artistName,
      isrc: t.isrc,
      durationMs: t.duration ? t.duration * 1000 : undefined,
      trackNumber: t.track_position ?? i + 1,
      discNumber: t.disk_number,
      album,
    })),
  }
}

/**
 * The catalog artist with exactly this name (pages linked from places that
 * only know a name or a MusicBrainz id, like Discover picks).
 */
export async function findArtistByName(
  name: string,
  opts?: BrowseOptions,
): Promise<BrowseArtist | null> {
  const want = normalize(name)
  const { artists } = await searchCatalog(name, opts)
  return artists.find((a) => normalize(a.name) === want) ?? null
}

/** One album by artist and title (requests made before catalog ids). */
export async function findAlbum(
  artistName: string,
  title: string,
  opts?: BrowseOptions,
): Promise<BrowseAlbum | null> {
  const { albums } = await searchCatalog(`${artistName} ${title}`, opts)
  const a = normalize(artistName)
  const t = normalize(cleanTitle(title))
  return (
    albums.find((x) => normalize(x.artistName) === a && normalize(x.title) === t) ??
    albums.find((x) => normalize(x.artistName) === a && normalize(x.title).startsWith(t)) ??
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
