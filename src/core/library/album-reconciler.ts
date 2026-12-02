import { isValidMbid } from '@/core/validation'
import { normalizeAlbumTitle } from './normalize'
import type { LibraryAlbum } from './sources/types'

export type ReconciledAlbum = {
  sourceAlbumId: string
  sourceArtistId: string
  title: string
  titleNormalized: string
  albumMbid: string | null
  /** Null for artists with no MusicBrainz id (matched by name instead). */
  artistMbid: string | null
  releaseYear: number | null
  primaryType: 'Album' | 'EP' | 'Single' | 'Compilation' | 'Live' | 'Other' | null
  matchMethod: 'mbid' | 'title_exact' | 'title_year' | null
  matchConfidence: number | null
}

function makeRow(
  album: LibraryAlbum,
  titleNormalized: string,
  artistMbid: string | null,
  releaseYear: number | null,
  primaryType: ReconciledAlbum['primaryType'],
  albumMbid: string | null,
  matchMethod: ReconciledAlbum['matchMethod'],
  matchConfidence: number | null,
): ReconciledAlbum {
  return {
    sourceAlbumId: album.sourceAlbumId,
    sourceArtistId: album.sourceArtistId,
    title: album.title,
    titleNormalized,
    albumMbid,
    artistMbid,
    releaseYear,
    primaryType,
    matchMethod,
    matchConfidence,
  }
}

/**
 * Albums as their source reports them, with no MusicBrainz lookups: the
 * album id only when the source (file tags, Lidarr) already carries one.
 */
export function albumsAsListed(
  artistMbid: string | null,
  albums: LibraryAlbum[],
): ReconciledAlbum[] {
  return albums.map((album) => {
    const tagged = isValidMbid(album.mbid) ? (album.mbid as string) : null
    return makeRow(
      album,
      normalizeAlbumTitle(album.title),
      artistMbid,
      album.releaseYear ?? null,
      album.primaryType ?? null,
      tagged,
      tagged ? 'mbid' : null,
      tagged ? 1 : null,
    )
  })
}
