import { realMbid } from '@/core/catalog/artist-id'
import { isCatalogId } from '@/core/catalog/ids'
import { errMsg } from '@/core/validation'
import type { DestinationTarget, TargetAddOptions, TargetResult } from './types'

// The built-in downloader as a request target: album requests and
// recommendation approvals queue the album itself instead of handing an
// artist to Lidarr. Artist approvals map Lidarr's monitor options:
//   none      -> nothing to fetch (discovery only)
//   selected  -> those albums (also what "popular" resolves to)
//   all       -> every studio album and EP
//   new       -> follow the artist; releases after today are fetched

type PlanAlbum = (req: {
  artistName: string
  artistMbid?: string
  releaseGroupMbid: string
  requestId?: number | null
  requestedByUserId?: number | null
}) => Promise<{ outcome: string; downloadId?: number; albumTitle?: string }>

type ArtistRef = { mbid: string; name: string; catalogId?: string }

export type DownloaderTargetDeps = {
  /** An album named by MusicBrainz release group (Discover picks). */
  planAlbum: PlanAlbum
  /** An album named by catalog id ("apple:123") -- everything from Search. */
  planCatalogAlbum: (req: {
    catalogAlbumId: string
    artistMbid?: string
    requestId?: number | null
    requestedByUserId?: number | null
  }) => Promise<{ outcome: string; downloadId?: number; albumTitle?: string }>
  /** Studio albums and EPs of an artist from Apple Music (its singles when it has neither). */
  studioAlbums: (artist: ArtistRef) => Promise<Array<{ catalogAlbumId: string; title: string }>>
  follow: (artist: ArtistRef, userId?: number) => Promise<void>
  unfollow: (key: string) => Promise<void>
  /**
   * A request was cancelled: stop its download(s). Anything another open
   * request still wants keeps going (one user can't cancel another's).
   */
  cancelDownload: (id: number, requestId?: number) => Promise<unknown>
  cancelArtistDownloads: (artist: {
    mbid?: string
    name: string
    requestId?: number
  }) => Promise<number>
  /** Another open whole-artist request for this artist exists. */
  otherArtistRequestOpen: (name: string, requestId?: number) => Promise<boolean>
  testConnection: () => Promise<{ success: boolean; message: string }>
}

const TARGET_ID = 'downloader-builtin'

export function createDownloaderTarget(deps: DownloaderTargetDeps): DestinationTarget {
  const fail = (error: string): TargetResult => ({
    success: false,
    targetType: 'downloader',
    targetId: 0,
    error,
  })

  // Ids are catalog ids ("apple:123") or, for albums picked on Discover,
  // MusicBrainz release groups.
  async function queueAlbums(artist: ArtistRef, albumIds: string[], options?: TargetAddOptions) {
    const outcomes = { queued: 0, owned: 0, unknown: 0 }
    let firstId: number | undefined
    for (const id of albumIds) {
      const ctx = {
        artistMbid: realMbid(artist.mbid),
        requestId: options?.requestId,
        requestedByUserId: options?.userId,
      }
      const res = isCatalogId(id)
        ? await deps.planCatalogAlbum({ ...ctx, catalogAlbumId: id })
        : await deps.planAlbum({ ...ctx, artistName: artist.name, releaseGroupMbid: id })
      if (res.outcome === 'queued' || res.outcome === 'already-queued') {
        outcomes.queued++
        firstId ??= res.downloadId
      } else if (res.outcome === 'owned') outcomes.owned++
      else outcomes.unknown++
    }
    return { outcomes, firstId }
  }

  return {
    id: TARGET_ID,
    name: 'Built-in Downloader',
    type: 'downloader',
    capabilities: ['addArtist', 'addAlbum'],

    async addAlbum(album, options) {
      try {
        const ctx = {
          artistMbid: realMbid(album.artistMbid),
          requestId: options?.requestId,
          requestedByUserId: options?.userId,
        }
        const res = album.catalogAlbumId
          ? await deps.planCatalogAlbum({ ...ctx, catalogAlbumId: album.catalogAlbumId })
          : await deps.planAlbum({
              ...ctx,
              artistName: album.artistName,
              releaseGroupMbid: album.releaseGroupMbid,
            })
        if (res.outcome === 'unknown') {
          return fail("Couldn't find this album's tracklist in Apple Music or Deezer")
        }
        return {
          success: true,
          targetType: 'downloader',
          targetId: 0,
          externalId: res.downloadId ?? `owned:${album.catalogAlbumId ?? album.releaseGroupMbid}`,
          ...(res.outcome === 'owned' ? { warning: 'Already in your library' } : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async addArtist(artist, options) {
      try {
        const mode = options?.monitorOption ?? 'none'
        const key = artist.mbid || artist.catalogId || artist.name
        if (mode === 'new') {
          await deps.follow(artist, options?.userId)
          return {
            success: true,
            targetType: 'downloader',
            targetId: 0,
            externalId: `artist:${key}|${artist.name}`,
          }
        }
        // "Selected" with nothing selected (a whole-artist request for an
        // artist whose only releases are singles) means the whole catalog.
        const picked = mode === 'selected' ? (options?.selectedAlbumIds ?? []) : []
        const ids =
          picked.length > 0
            ? picked
            : mode === 'all' || mode === 'selected'
              ? (await deps.studioAlbums(artist)).map((a) => a.catalogAlbumId)
              : []
        if ((mode === 'all' || mode === 'selected') && ids.length === 0) {
          return fail('Apple Music lists no releases for this artist yet')
        }
        const { outcomes } = await queueAlbums(artist, ids, options)
        const notes = [
          outcomes.owned ? `${outcomes.owned} already owned` : null,
          outcomes.unknown ? `${outcomes.unknown} not found in any catalog` : null,
        ].filter(Boolean)
        return {
          success: ids.length === 0 || outcomes.queued + outcomes.owned > 0,
          targetType: 'downloader',
          targetId: 0,
          externalId: `artist:${key}|${artist.name}`,
          ...(notes.length ? { warning: `${outcomes.queued} queued; ${notes.join(', ')}` } : {}),
          ...(ids.length > 0 && outcomes.queued + outcomes.owned === 0
            ? { error: 'None of the albums could be found in a catalog' }
            : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async removeArtist(externalId, options) {
      // "artist:<mbid, catalog id or name>|<name>" (older rows: "artist:<mbid>").
      const [key = '', name = ''] = String(externalId)
        .replace(/^artist:/, '')
        .split('|')
      const isMbid = /^[0-9a-f-]{36}$/i.test(key)
      const requestId = options?.requestId
      // Someone else still wants this artist: leave the follow and downloads alone.
      if (await deps.otherArtistRequestOpen(name || key, requestId)) {
        return { success: true, targetType: 'downloader', targetId: 0 }
      }
      await deps.unfollow(isMbid || key.includes(':') ? key : `name:${key.toLowerCase()}`)
      const n = await deps.cancelArtistDownloads({
        mbid: isMbid ? key : undefined,
        name: name || key,
        requestId,
      })
      return {
        success: true,
        targetType: 'downloader',
        targetId: 0,
        ...(n ? { warning: `stopped ${n} download(s)` } : {}),
      }
    },

    async unmonitorAlbum(externalId, options) {
      const id = Number(externalId)
      if (Number.isFinite(id)) await deps.cancelDownload(id, options?.requestId)
      return { success: true, targetType: 'downloader', targetId: 0 }
    },

    testConnection: deps.testConnection,
  }
}
