import type { AlbumCatalog, CatalogAlbumPick } from '@/core/pipeline/resolve'
import { findAlbum, findArtistByName, getArtist } from './browse'

// Edition names that aren't the album as first released.
const EDITION =
  /\b(deluxe|extended|expanded|anniversary|remaster(ed)?|edition|bonus|reissue|super deluxe)\b/i

// Scans run in the background: Deezer first, Apple Music as the backup.
const BACKGROUND = { prefer: 'deezer' as const }

/**
 * Discover's album picks from the music catalog (Apple Music first, Deezer
 * when Apple has nothing): real, downloadable releases with their covers.
 */
export function createAlbumCatalog(): AlbumCatalog {
  return {
    async findAlbum(artistName, title) {
      const a = await findAlbum(artistName, title, BACKGROUND)
      return a ? toPick(a) : null
    },

    // The artist's newest studio album that's already out, preferring the
    // plain edition over deluxe/extended versions of the same record.
    async newestStudioAlbum(artistName) {
      const artist = await findArtistByName(artistName, BACKGROUND)
      if (!artist) return null
      const found = await getArtist(artist.id)
      const today = new Date().toISOString().slice(0, 10)
      const studio = (found?.albums ?? []).filter(
        (a) => a.kind === 'album' && (!a.releaseDate || a.releaseDate <= today),
      )
      const plain = studio.find((a) => !EDITION.test(a.title)) ?? studio[0]
      return plain ? toPick(plain) : null
    },
  }
}

function toPick(a: {
  id: string
  title: string
  kind: CatalogAlbumPick['kind']
  releaseDate?: string
  coverUrl?: string
}): CatalogAlbumPick {
  return {
    id: a.id,
    title: a.title,
    kind: a.kind,
    releaseDate: a.releaseDate,
    coverUrl: a.coverUrl,
  }
}
