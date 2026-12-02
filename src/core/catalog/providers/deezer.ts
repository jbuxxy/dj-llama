import PQueue from 'p-queue'
import { cachedCatalog } from '../cache'
import type { CatalogAlbum, CatalogProvider, CatalogTrack } from '../types'

// Deezer's free public API as a catalog: background work (scans,
// downloads, follows) asks Deezer first so the anonymous Apple Music token
// isn't worn out. Its weak spots, compared with Apple: release dates are
// often the reissue's, and compilations aren't always marked.

// Deezer allows 50 requests per 5 seconds per IP; stay under it.
const queue = new PQueue({ concurrency: 4, interval: 5000, intervalCap: 40 })

/** One Deezer API call, paced and retried on its quota error. Shared with browse.ts. */
export function deezerGet<T>(path: string): Promise<T> {
  return cachedCatalog('deezer', path, () => queue.add(() => fetchNow<T>(path)) as Promise<T>)
}

async function fetchNow<T>(path: string, attempt = 0): Promise<T> {
  const res = await fetch(`https://api.deezer.com${path}`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`Deezer returned ${res.status}`)
  const body = (await res.json()) as T & { error?: { code?: number; message?: string } }
  // Code 4 = "Quota limit exceeded".
  if (body.error?.code === 4 && attempt < 3) {
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
    return fetchNow<T>(path, attempt + 1)
  }
  if (body.error) throw new Error(`Deezer: ${body.error.message ?? 'error'}`)
  return body
}

type DzArtist = { id: number; name: string }
type DzAlbum = {
  id: number
  title: string
  record_type?: string
  release_date?: string
  upc?: string
  nb_tracks?: number
  cover_xl?: string
  cover_big?: string
  artist?: DzArtist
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

const COMPILATION_TITLE =
  /^(the )?hits$|\b(greatest hits|hits collection|very best|best of|collection|anthology|the essential|retrospective|definitive)\b|\b\d+ (greatest )?hits\b/i

function toAlbum(a: DzAlbum, fallbackArtist?: string): CatalogAlbum {
  const type = (a.record_type ?? '').toLowerCase()
  return {
    provider: 'deezer',
    id: String(a.id),
    title: a.title,
    artistName: a.artist?.name ?? fallbackArtist ?? '',
    releaseDate: a.release_date,
    upc: a.upc,
    isCompilation: type === 'compile' || COMPILATION_TITLE.test(a.title),
    isSingle: type === 'single',
    trackCount: a.nb_tracks,
    coverUrl: a.cover_xl ?? a.cover_big,
  }
}

function toTrack(t: DzTrack, album?: CatalogAlbum): CatalogTrack {
  return {
    provider: 'deezer',
    id: String(t.id),
    title: t.title,
    artistName: t.artist?.name ?? album?.artistName ?? '',
    isrc: t.isrc,
    durationMs: t.duration ? t.duration * 1000 : undefined,
    trackNumber: t.track_position,
    discNumber: t.disk_number,
    album: album ?? (t.album ? toAlbum(t.album, t.artist?.name) : undefined),
  }
}

// Search results carry only an album's id and title; its type and date
// (needed to tell the original album from compilations) need /album/{id}.
async function hydrate(albumIds: number[]): Promise<Map<number, CatalogAlbum>> {
  const out = new Map<number, CatalogAlbum>()
  await Promise.all(
    [...new Set(albumIds)].slice(0, 12).map(async (id) => {
      const a = await deezerGet<DzAlbum>(`/album/${id}`).catch(() => null)
      if (a) out.set(id, toAlbum(a))
    }),
  )
  return out
}

const q = (s: string) => encodeURIComponent(s.replace(/"/g, ''))

export function createDeezerCatalogProvider(): CatalogProvider {
  return {
    id: 'deezer',

    async searchTrack(artistName, title) {
      const res = await deezerGet<{ data?: DzTrack[] }>(
        `/search/track?limit=25&q=artist:"${q(artistName)}" track:"${q(title)}"`,
      )
      const tracks = res.data ?? []
      const albums = await hydrate(tracks.flatMap((t) => (t.album ? [t.album.id] : [])))
      return tracks.map((t) => toTrack(t, t.album ? albums.get(t.album.id) : undefined))
    },

    async byIsrc(isrc) {
      const t = await deezerGet<DzTrack>(`/track/isrc:${encodeURIComponent(isrc)}`).catch(
        () => null,
      )
      if (!t?.id) return []
      const albums = t.album ? await hydrate([t.album.id]) : new Map()
      return [toTrack(t, t.album ? albums.get(t.album.id) : undefined)]
    },

    async albumTracks(albumId) {
      const album = await deezerGet<DzAlbum & { tracks?: { data?: DzTrack[] } }>(
        `/album/${albumId}`,
      )
      const meta = toAlbum(album)
      const res = await deezerGet<{ data?: DzTrack[] }>(`/album/${albumId}/tracks?limit=200`)
      return (res.data ?? []).map((t) => toTrack(t, meta))
    },

    async albumsByUpc(upcs) {
      const out: CatalogAlbum[] = []
      for (const upc of upcs.slice(0, 8)) {
        const a = await deezerGet<DzAlbum>(`/album/upc:${encodeURIComponent(upc)}`).catch(
          () => null,
        )
        if (a?.id && !out.some((o) => o.id === String(a.id))) out.push(toAlbum(a))
      }
      return out
    },

    async searchAlbum(artistName, title) {
      const res = await deezerGet<{ data?: DzAlbum[] }>(
        `/search/album?limit=25&q=artist:"${q(artistName)}" album:"${q(title)}"`,
      )
      return (res.data ?? []).map((a) => toAlbum(a))
    },

    async artistAlbums(artistName) {
      const found = await deezerGet<{ data?: DzArtist[] }>(
        `/search/artist?limit=5&q=${q(artistName)}`,
      )
      const artist = (found.data ?? []).find(
        (a) => a.name.toLowerCase() === artistName.toLowerCase(),
      )
      if (!artist) return []
      const res = await deezerGet<{ data?: DzAlbum[] }>(`/artist/${artist.id}/albums?limit=200`)
      return (res.data ?? [])
        .map((a) => toAlbum(a, artist.name))
        .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))
    },
  }
}
