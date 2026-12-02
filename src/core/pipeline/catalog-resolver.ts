import { type Catalog, createCatalog } from '@/core/catalog'
import { createArtistIdentity } from '@/core/catalog/artist-identity'
import { findArtistByName } from '@/core/catalog/browse'
import { createAppleCatalogProvider } from '@/core/catalog/providers/apple'
import { createDeezerCatalogProvider } from '@/core/catalog/providers/deezer'
import { createYoutubeCatalogProvider } from '@/core/catalog/providers/youtube'
import { createAlbumCatalog } from '@/core/catalog/recommend'
import { createLastFmClient } from '@/core/clients/lastfm'
import { createListenBrainzClient } from '@/core/clients/listenbrainz'
import type { Database } from '@/db'
import { findKnownArtistByMbid, findKnownArtistByName } from '@/db/queries/artists'
import type { CatalogResolverDeps } from './resolve-catalog'

/**
 * Everything one Discover scan needs to resolve picks without MusicBrainz:
 * known artists from the database, the music catalog (Apple Music, then
 * Deezer, then YouTube Music), Last.fm for genre tags when a key is set,
 * and ListenBrainz's own metadata for songs it names only by id.
 */
export function buildCatalogResolver(opts: {
  db: Database
  lastfmApiKey?: string | null
  catalog?: Catalog | null
}): CatalogResolverDeps {
  const lastfm = opts.lastfmApiKey ? createLastFmClient(opts.lastfmApiKey) : null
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
      knownByMbid: (mbid) => findKnownArtistByMbid(opts.db, mbid),
      knownByName: (name) => findKnownArtistByName(opts.db, name),
      findCatalogArtist: (name) => findArtistByName(name),
      async tagsFor(name, mbid) {
        const fromLb = mbid ? await listenbrainz.getArtistGenres(mbid).catch(() => []) : []
        if (fromLb.length > 0) return fromLb
        return lastfm ? await lastfm.getTopTags(name).catch(() => []) : []
      },
    }),
    albums: createAlbumCatalog(),
    resolveRecording: (wanted) => catalog.resolveRecording(wanted),
    recordingNames: (mbids) => listenbrainz.getRecordingNames(mbids),
  }
}
