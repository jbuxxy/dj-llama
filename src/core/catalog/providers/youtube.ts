import {
  type BridgeAlbum,
  type BridgeAlbumHit,
  type BridgeSong,
  bridge,
} from '@/core/acquire/sources/youtube'
import type { CatalogAlbum, CatalogProvider, CatalogTrack } from '../types'

// YouTube Music as the last catalog fallback (after Apple Music and Deezer),
// through the same ytmusicapi bridge the YouTube download source uses. It
// has almost everything but no ISRCs and only release years, so it's used
// only when the others can't answer.

export function ytAlbum(a: BridgeAlbumHit | (BridgeAlbum & { browseId: string })): CatalogAlbum {
  const type = ('type' in a ? (a.type ?? '') : '').toLowerCase()
  return {
    provider: 'youtube',
    id: a.browseId,
    title: a.title,
    artistName: a.artists.join(', '),
    releaseDate: a.year ?? undefined,
    isSingle: type === 'single',
    isCompilation: false,
    coverUrl: 'coverUrl' in a ? (a.coverUrl ?? undefined) : undefined,
  }
}

export function ytTrack(s: BridgeSong, album?: CatalogAlbum): CatalogTrack {
  return {
    provider: 'youtube',
    id: s.videoId,
    title: s.title,
    artistName: s.artists.join(', '),
    durationMs: s.durationSeconds ? s.durationSeconds * 1000 : undefined,
    trackNumber: s.trackNumber ?? undefined,
    album:
      album ??
      (s.albumId
        ? {
            provider: 'youtube',
            id: s.albumId,
            title: s.albumTitle ?? '',
            artistName: s.artists.join(', '),
            coverUrl: s.coverUrl ?? undefined,
          }
        : undefined),
  }
}

export function createYoutubeCatalogProvider(): CatalogProvider {
  return {
    id: 'youtube',

    async searchTrack(artistName, title) {
      const res = await bridge<{ songs?: BridgeSong[] }>([
        'search',
        `${artistName} ${title}`,
        '--kind',
        'songs',
        '--limit',
        '15',
      ])
      return (res.songs ?? []).map((s) => ytTrack(s))
    },

    async albumTracks(albumId) {
      const a = await bridge<BridgeAlbum>(['album', albumId])
      const album = ytAlbum({ ...a, browseId: albumId })
      return a.tracks.map((s) => ytTrack(s, album))
    },

    async searchAlbum(artistName, title) {
      const res = await bridge<{ albums?: BridgeAlbumHit[] }>([
        'search',
        `${artistName} ${title}`,
        '--kind',
        'albums',
        '--limit',
        '15',
      ])
      return (res.albums ?? []).map(ytAlbum)
    },
  }
}
