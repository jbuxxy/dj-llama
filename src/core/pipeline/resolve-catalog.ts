import type { ResolvedRecording } from '@/core/catalog'
import type { ArtistIdentity, ArtistIdentityService } from '@/core/catalog/artist-identity'
import { isCatalogId } from '@/core/catalog/ids'
import type { DiscoveredArtist, PipelineProgress, ResolvedArtist } from '@/core/types'
import type { AlbumCatalog, CatalogAlbumPick, TrackCandidate } from './resolve'

// Discover's resolve step without MusicBrainz: who each suggested artist is
// (artist-identity.ts) and which album to recommend, from the music catalog
// (Apple Music first; Deezer, then YouTube Music, while Apple is rate
// limiting). Produces the same ResolvedArtist shape resolve.ts does, so
// scoring, filtering and storing are unchanged.

export type CatalogResolverDeps = {
  identity: ArtistIdentityService
  albums: AlbumCatalog
  /** A song's original album (catalog chain, by ISRC where it can). */
  resolveRecording: (wanted: {
    artistName: string
    title: string
  }) => Promise<ResolvedRecording | null>
  /** Artist + title for songs known only by recording MBID (ListenBrainz). */
  recordingNames?: (mbids: string[]) => Promise<Map<string, { artistName: string; title: string }>>
  /** An artist photo when the catalog had none (AudioDB, fanart.tv...). */
  image?: (
    /** The artist's MusicBrainz id when known, else its DJ Llama key. */
    id: string,
    name: string,
  ) => Promise<{ url?: string; logoUrl?: string; failed?: boolean }>
}

const isStudio = (p: CatalogAlbumPick | null): p is CatalogAlbumPick =>
  !!p && (p.kind === 'album' || p.kind === 'ep')

async function withImage(
  who: ArtistIdentity,
  deps: CatalogResolverDeps,
): Promise<{ imageUrl?: string; logoUrl?: string; imageFailed?: boolean }> {
  if (who.imageUrl) return { imageUrl: who.imageUrl }
  if (!deps.image) return {}
  // A MusicBrainz id lets fanart.tv/musicinfo help; otherwise by name.
  const img = await deps.image(who.musicbrainzId ?? who.artistKey, who.name).catch(() => null)
  return { imageUrl: img?.url, logoUrl: img?.logoUrl, imageFailed: img?.failed }
}

function resolvedFrom(
  who: ArtistIdentity,
  image: Awaited<ReturnType<typeof withImage>>,
  album: CatalogAlbumPick,
  discoveries: DiscoveredArtist[],
): ResolvedArtist {
  return {
    artistKey: who.artistKey,
    musicbrainzId: who.musicbrainzId,
    catalogArtistId: who.catalogArtistId,
    name: who.name,
    disambiguation: who.disambiguation,
    tags: who.genres,
    genres: who.genres,
    ...image,
    streamingUrls: who.streamingUrls,
    beginYear: who.beginYear,
    endYear: who.endYear,
    discoveries: discoveries.map((d) => ({ ...d, musicbrainzId: who.musicbrainzId })),
    kind: 'album',
    releaseGroupMbid: album.id,
    releaseDate: album.releaseDate,
    suggestedAlbum: {
      releaseGroupId: album.id,
      title: album.title,
      type: album.kind === 'ep' ? 'EP' : 'Album',
      coverUrl: album.coverUrl,
    },
  }
}

/**
 * Artist suggestions (AI, ListenBrainz) and missing-album
 * suggestions, each to one album recommendation. Artists the catalog
 * doesn't know, and suggestions with no studio album or EP, are dropped.
 */
export async function resolveViaCatalog(
  discovered: DiscoveredArtist[],
  deps: CatalogResolverDeps,
  onProgress?: (progress: PipelineProgress) => void,
): Promise<ResolvedArtist[]> {
  // One rec per missing album; artist suggestions merged per artist.
  const groups = new Map<string, DiscoveredArtist[]>()
  for (const d of discovered) {
    const key = d.releaseGroupMbid
      ? `album:${d.releaseGroupMbid}`
      : `artist:${d.musicbrainzId ?? d.name.toLowerCase()}`
    groups.set(key, [...(groups.get(key) ?? []), d])
  }

  const out: ResolvedArtist[] = []
  let current = 0
  for (const [key, discoveries] of groups) {
    current++
    const first = discoveries[0] as DiscoveredArtist
    onProgress?.({
      stage: 'resolve',
      current,
      total: groups.size,
      message: `Resolving ${first.suggestedAlbum ?? first.name}...`,
    })
    try {
      const who = await deps.identity.identify(
        first.name,
        first.musicbrainzId,
        discoveries.flatMap((d) => d.genres ?? []),
      )
      if (!who) continue

      let album: CatalogAlbumPick | null = null
      if (key.startsWith('album:') && isCatalogId(first.releaseGroupMbid)) {
        // Missing-album suggestions already come from the catalog.
        album = {
          id: first.releaseGroupMbid as string,
          title: first.suggestedAlbum ?? '',
          kind: 'album',
          releaseDate: first.releaseDate,
        }
      } else {
        const suggested = discoveries.find((d) => d.suggestedAlbum)?.suggestedAlbum
        const hit = suggested ? await deps.albums.findAlbum(who.name, suggested) : null
        album = isStudio(hit) ? hit : await deps.albums.newestStudioAlbum(who.name)
      }
      if (!isStudio(album)) continue
      out.push(resolvedFrom(who, await withImage(who, deps), album, discoveries))
    } catch {
      // One unresolvable suggestion never sinks the scan.
    }
  }
  return out
}

/**
 * A suggested song to the album it first appeared on (by ISRC in the
 * catalog). Songs that only exist on singles or compilations are dropped:
 * recommendations are albums.
 */
export async function resolveTrackViaCatalog(
  track: TrackCandidate,
  deps: CatalogResolverDeps,
  known?: { artistName: string; title: string },
): Promise<ResolvedArtist | null> {
  try {
    const artistName = known?.artistName ?? track.artistName
    const title = known?.title ?? track.trackName
    if (!artistName || !title) return null
    const rec = await deps.resolveRecording({ artistName, title })
    const original = rec?.originalAlbum
    if (!original || original.isCompilation || original.isSingle) return null
    const who = await deps.identity.identify(original.artistName || artistName)
    if (!who) return null
    const album: CatalogAlbumPick = {
      id: `${original.provider}:${original.id}`,
      title: original.title,
      kind: 'album',
      releaseDate: original.releaseDate,
      coverUrl: original.coverUrl,
    }
    return resolvedFrom(who, await withImage(who, deps), album, [
      {
        name: who.name,
        musicbrainzId: who.musicbrainzId,
        similarityScore: track.similarityScore,
        aiReasoning: track.aiReasoning,
        source: track.source,
        releaseGroupMbid: album.id,
        releaseDate: album.releaseDate,
      },
    ])
  } catch {
    return null
  }
}

/** Fill in artist + title for songs that arrived as a bare recording MBID. */
export async function namesForRecordings(
  tracks: TrackCandidate[],
  deps: CatalogResolverDeps,
): Promise<Map<string, { artistName: string; title: string }>> {
  const ids = tracks
    .filter((t) => t.recordingMbid && !t.trackName)
    .map((t) => t.recordingMbid as string)
  if (ids.length === 0 || !deps.recordingNames) return new Map()
  return deps.recordingNames(ids).catch(() => new Map())
}
