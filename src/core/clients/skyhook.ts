import { TtlCache } from '@/core/cache/ttl-cache'
import type { LidarrAlbumLookupResult, LidarrArtist } from './lidarr'

// The public metadata server behind Lidarr's own search (MusicBrainz data,
// cover art and fanart images, community ratings). DJ Llama calls it
// directly so Search & Request, artist and album pages work with no Lidarr
// install -- results keep Lidarr's lookup shapes, so the same ranking code
// serves either way. Every id it returns is a MusicBrainz id.

const BASE = 'https://api.lidarr.audio/api/v0.4'
// A cold query on their side (big artists) can take well over 15s; warm ones ~1s.
const TIMEOUT_MS = 30_000
const CACHE_TTL_MS = 10 * 60_000

type RawImage = { CoverType?: string; Url?: string; remoteUrl?: string }
type RawRating = { Count?: number; Value?: number }
type RawArtist = {
  id: string
  artistname: string
  genres?: string[]
  images?: RawImage[]
  rating?: RawRating
}
type RawAlbum = {
  id: string
  title: string
  disambiguation?: string
  artistid: string
  artists?: RawArtist[]
  type?: string
  secondarytypes?: string[]
  releasedate?: string
  images?: RawImage[]
  rating?: RawRating
}

const images = (raw?: RawImage[]) =>
  (raw ?? [])
    .filter((i) => i.remoteUrl || i.Url)
    // Straight from the source (Cover Art Archive / fanart.tv), not the
    // metadata server's resizing cache.
    .map((i) => ({
      coverType: (i.CoverType ?? '').toLowerCase(),
      url: (i.remoteUrl || i.Url) as string,
    }))

const ratings = (r?: RawRating) =>
  r && typeof r.Count === 'number' ? { votes: r.Count, value: r.Value ?? 0 } : undefined

function toArtist(a: RawArtist): LidarrArtist {
  return {
    id: 0,
    artistName: a.artistname,
    foreignArtistId: a.id,
    qualityProfileId: 0,
    rootFolderPath: '',
    monitored: false,
    status: '',
    genres: a.genres ?? [],
    images: images(a.images),
    ratings: ratings(a.rating),
  }
}

function toAlbum(a: RawAlbum): LidarrAlbumLookupResult & { secondaryTypes?: string[] } {
  const artist = a.artists?.find((x) => x.id === a.artistid) ?? a.artists?.[0]
  return {
    title: a.title,
    disambiguation: a.disambiguation || undefined,
    foreignAlbumId: a.id,
    releaseDate: a.releasedate,
    albumType: a.type,
    secondaryTypes: a.secondarytypes ?? [],
    images: images(a.images),
    ratings: ratings(a.rating),
    artist: artist ? { artistName: artist.artistname, foreignArtistId: artist.id } : undefined,
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  })
  if (res.status === 404) return null as T
  if (!res.ok) throw new Error(`Metadata server returned ${res.status}`)
  return (await res.json()) as T
}

const MBID = /^lidarr:([0-9a-f-]{36})$/i

/**
 * lookupArtist / lookupAlbum with the same terms Lidarr's lookup accepts:
 * free text, or `lidarr:<mbid>` for one specific artist or release group.
 */
export function createMetadataLookupClient() {
  const artistCache = new TtlCache<LidarrArtist[]>(CACHE_TTL_MS, 300)
  const albumCache = new TtlCache<LidarrAlbumLookupResult[]>(CACHE_TTL_MS, 300)

  function lookupArtist(term: string): Promise<LidarrArtist[]> {
    return artistCache.get(term, async () => {
      const id = term.match(MBID)?.[1]
      if (id) {
        const a = await get<RawArtist | null>(`/artist/${id}`)
        return a ? [toArtist(a)] : []
      }
      // Typed searches return bare objects; 'all' wraps them as { artist }.
      const rows = await get<Array<RawArtist & { artist?: RawArtist }>>(
        `/search?type=artist&query=${encodeURIComponent(term)}`,
      )
      return (rows ?? []).flatMap((r) => {
        const a = r.artist ?? (r.artistname ? r : null)
        return a ? [toArtist(a)] : []
      })
    })
  }

  function lookupAlbum(term: string): Promise<LidarrAlbumLookupResult[]> {
    return albumCache.get(term, async () => {
      const id = term.match(MBID)?.[1]
      if (id) {
        const a = await get<RawAlbum | null>(`/album/${id}`)
        return a ? [toAlbum(a)] : []
      }
      const rows = await get<Array<RawAlbum & { album?: RawAlbum }>>(
        `/search?type=album&query=${encodeURIComponent(term)}`,
      )
      return (rows ?? []).flatMap((r) => {
        const a = r.album ?? (r.title ? r : null)
        return a ? [toAlbum(a)] : []
      })
    })
  }

  return { lookupArtist, lookupAlbum }
}

let shared: ReturnType<typeof createMetadataLookupClient> | null = null
export function getMetadataLookupClient() {
  shared ??= createMetadataLookupClient()
  return shared
}
