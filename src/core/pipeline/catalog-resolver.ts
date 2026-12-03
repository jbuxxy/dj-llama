import { type Catalog, createCatalog } from '@/core/catalog'
import { createArtistIdentity } from '@/core/catalog/artist-identity'
import { findArtistByName } from '@/core/catalog/browse'
import { createAppleCatalogProvider } from '@/core/catalog/providers/apple'
import { createDeezerCatalogProvider } from '@/core/catalog/providers/deezer'
import { createYoutubeCatalogProvider } from '@/core/catalog/providers/youtube'
import { createAlbumCatalog } from '@/core/catalog/recommend'
import { createListenBrainzClient } from '@/core/clients/listenbrainz'
import type { Database } from '@/db'
import { findKnownArtist, findKnownArtistByName } from '@/db/queries/artists'
import type { CatalogResolverDeps } from './resolve-catalog'

/**
 * Everything one Discover scan needs to resolve picks without MusicBrainz:
 * known artists from the database, the music catalog (Apple Music, then
 * Deezer, then YouTube Music), and ListenBrainz for genre tags and for
 * songs it names only by id.
 */
export function buildCatalogResolver(opts: {
  db: Database
  catalog?: Catalog | null
}): CatalogResolverDeps {
  const listenbrainz = createListenBrainzClient()
  const catalog =
    opts.catalog ??
    createCatalog([
      createAppleCatalogProvider(),
      createDeezerCatalogProvider(),
      createYoutubeCatalogProvider(),
    ])
  return {
    identity: createArtistIdentity({
      knownByIds: (ids) => findKnownArtist(opts.db, ids),
      knownByName: (name) => findKnownArtistByName(opts.db, name),
      findCatalogArtist: (name) => findArtistByName(name),
      tagsFor: async (_name, musicbrainzId) =>
        musicbrainzId ? await listenbrainz.getArtistGenres(musicbrainzId).catch(() => []) : [],
    }),
    albums: createAlbumCatalog(),
    resolveRecording: (wanted) => catalog.resolveRecording(wanted),
    recordingNames: (mbids) => listenbrainz.getRecordingNames(mbids),
  }
}
