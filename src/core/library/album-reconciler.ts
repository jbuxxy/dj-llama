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
  /** 'title_*' only on rows stored before MusicBrainz lookups were removed. */
  matchMethod: 'mbid' | 'title_exact' | 'title_year' | null
  matchConfidence: number | null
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
    return {
      sourceAlbumId: album.sourceAlbumId,
      sourceArtistId: album.sourceArtistId,
      title: album.title,
      titleNormalized: normalizeAlbumTitle(album.title),
      albumMbid: tagged,
      artistMbid,
      releaseYear: album.releaseYear ?? null,
      primaryType: album.primaryType ?? null,
      matchMethod: tagged ? 'mbid' : null,
      matchConfidence: tagged ? 1 : null,
    }
  })
}
