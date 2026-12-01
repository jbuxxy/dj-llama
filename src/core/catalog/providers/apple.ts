import { fetchCatalog, getDeveloperToken } from '@/core/clients/apple-music'
import type { CatalogAlbum, CatalogProvider, CatalogTrack } from '../types'

// Apple Music catalog: the most accurate source in the 2026-12-01 live
// comparison (10/10 found incl. regional/new releases, ISRC on every
// result, *original* release dates). Uses the same anonymous web-player
// token as playlist import (core/clients/apple-music.ts); an official
// MusicKit key hits the same endpoints, so switching later is only a
// token change.

const STOREFRONT = 'us'

type AmpArtwork = { url?: string }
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
}
type AmpSong = {
  id: string
  attributes: {
    name: string
    artistName: string
    albumName?: string
    isrc?: string
    durationInMillis?: number
    trackNumber?: number
    discNumber?: number
    releaseDate?: string
    artwork?: AmpArtwork
    url?: string
  }
  relationships?: { albums?: { data?: AmpAlbum[] } }
}

const cover = (art?: AmpArtwork) => art?.url?.replace('{w}', '1200').replace('{h}', '1200')

function toAlbum(a: AmpAlbum | undefined, song?: AmpSong): CatalogAlbum | undefined {
  if (!a) return undefined
  const at = a.attributes
  return {
    provider: 'apple',
    id: a.id,
    title: at?.name ?? song?.attributes.albumName ?? '',
    artistName: at?.artistName ?? song?.attributes.artistName ?? '',
    releaseDate: at?.releaseDate ?? song?.attributes.releaseDate,
    upc: at?.upc,
    isCompilation: at?.isCompilation,
    isSingle: at?.isSingle,
    trackCount: at?.trackCount,
    coverUrl: cover(at?.artwork ?? song?.attributes.artwork),
  }
}

// "https://music.apple.com/us/album/walking-on-sunshine/724739256?i=724739482" -> "724739256"
function albumIdFromUrl(url?: string): string | undefined {
  return url?.match(/\/album\/[^/]+\/(\d+)/)?.[1]
}

function toTrack(s: AmpSong, hydrated?: Map<string, AmpAlbum>): CatalogTrack {
  const related = s.relationships?.albums?.data?.[0]
  const albumId = related?.id ?? albumIdFromUrl(s.attributes.url)
  const album = related?.attributes ? related : albumId ? hydrated?.get(albumId) : undefined
  return {
    provider: 'apple',
    id: s.id,
    title: s.attributes.name,
    artistName: s.attributes.artistName,
    isrc: s.attributes.isrc,
    durationMs: s.attributes.durationInMillis,
    trackNumber: s.attributes.trackNumber,
    discNumber: s.attributes.discNumber,
    album: album ? toAlbum(album, s) : albumId ? toAlbum({ id: albumId }, s) : undefined,
  }
}

async function get<T>(path: string): Promise<T> {
  return fetchCatalog<T>(path, await getDeveloperToken())
}

// Search results carry no album relationship even with include=albums
// (confirmed 2026-12-01), so their compilation/single flags and dates are
// unknown -- which let a 2013 compilation beat the real 1985 album. Each
// song's URL names its album id; fetch those albums' attributes in batches.
async function hydrateAlbums(songs: AmpSong[]): Promise<Map<string, AmpAlbum>> {
  const ids = [
    ...new Set(
      songs
        .filter((s) => !s.relationships?.albums?.data?.[0]?.attributes)
        .map((s) => albumIdFromUrl(s.attributes.url))
        .filter((id): id is string => !!id),
    ),
  ]
  const out = new Map<string, AmpAlbum>()
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100).join(',')
    const res = await get<{ data?: AmpAlbum[] }>(`/v1/catalog/${STOREFRONT}/albums?ids=${batch}`)
    for (const a of res.data ?? []) out.set(a.id, a)
  }
  return out
}

export function createAppleCatalogProvider(): CatalogProvider {
  return {
    id: 'apple',

    async searchTrack(artistName, title) {
      const term = encodeURIComponent(`${artistName} ${title}`)
      const res = await get<{ results?: { songs?: { data?: AmpSong[] } } }>(
        `/v1/catalog/${STOREFRONT}/search?types=songs&limit=25&include=albums&term=${term}`,
      )
      const songs = res.results?.songs?.data ?? []
      const albums = await hydrateAlbums(songs)
      return songs.map((s) => toTrack(s, albums))
    },

    // Apple caps an ISRC lookup at a few dozen releases with no next page, and
    // for a much-compiled hit that page can be all compilations (confirmed:
    // "Walking On Sunshine" returned 29 comps and not the 1985 album). Callers
    // should union this with searchTrack filtered to the same ISRC -- see
    // resolveRecording in ../index.ts.
    async byIsrc(isrc) {
      const res = await get<{ data?: AmpSong[] }>(
        `/v1/catalog/${STOREFRONT}/songs?filter[isrc]=${encodeURIComponent(isrc)}&include=albums`,
      )
      const songs = res.data ?? []
      const albums = await hydrateAlbums(songs)
      return songs.map((s) => toTrack(s, albums))
    },

    async albumsByUpc(upcs) {
      const out: CatalogAlbum[] = []
      // One UPC per request: Apple's filter[upc] takes a list, but returns
      // nothing at all when any one of them is unknown.
      for (const upc of upcs.slice(0, 8)) {
        const res = await get<{ data?: AmpAlbum[] }>(
          `/v1/catalog/${STOREFRONT}/albums?filter[upc]=${encodeURIComponent(upc)}`,
        ).catch(() => ({ data: [] as AmpAlbum[] }))
        for (const a of res.data ?? []) {
          const album = toAlbum(a)
          if (album && !out.some((o) => o.id === album.id)) out.push(album)
        }
      }
      return out
    },

    async searchAlbum(artistName, title) {
      const term = encodeURIComponent(`${artistName} ${title}`)
      const res = await get<{ results?: { albums?: { data?: AmpAlbum[] } } }>(
        `/v1/catalog/${STOREFRONT}/search?types=albums&limit=25&term=${term}`,
      )
      return (res.results?.albums?.data ?? [])
        .map((a) => toAlbum(a))
        .filter((a): a is CatalogAlbum => !!a)
    },

    async artistAlbums(artistName) {
      const term = encodeURIComponent(artistName)
      const found = await get<{
        results?: { artists?: { data?: Array<{ id: string; attributes?: { name: string } }> } }
      }>(`/v1/catalog/${STOREFRONT}/search?types=artists&limit=5&term=${term}`)
      const artist = (found.results?.artists?.data ?? []).find(
        (a) => a.attributes?.name.toLowerCase() === artistName.toLowerCase(),
      )
      if (!artist) return []
      const res = await get<{ data?: AmpAlbum[] }>(
        `/v1/catalog/${STOREFRONT}/artists/${artist.id}/albums?limit=100`,
      )
      return (res.data ?? [])
        .map((a) => toAlbum(a))
        .filter((a): a is CatalogAlbum => !!a)
        .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))
    },

    async albumTracks(albumId) {
      const res = await get<{
        data?: Array<AmpAlbum & { relationships?: { tracks?: { data?: AmpSong[] } } }>
      }>(`/v1/catalog/${STOREFRONT}/albums/${encodeURIComponent(albumId)}?include=tracks`)
      const album = res.data?.[0]
      const songs = album?.relationships?.tracks?.data ?? []
      return songs.map((s) => ({ ...toTrack(s), album: toAlbum(album, s) }))
    },
  }
}
