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

export type DownloaderTargetDeps = {
  planAlbum: PlanAlbum
  /** Studio albums and EPs of an artist (its singles when it has neither). */
  studioAlbums: (artistMbid: string) => Promise<Array<{ id: string; title: string }>>
  follow: (artist: { mbid: string; name: string }, userId?: number) => Promise<void>
  unfollow: (artistMbid: string) => Promise<void>
  /** Stop downloads: one by id, or every pending one for an artist. */
  cancelDownload: (id: number) => Promise<void>
  cancelArtistDownloads: (artistMbid: string) => Promise<number>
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

  async function queueAlbums(
    artist: { mbid: string; name: string },
    releaseGroupIds: string[],
    options?: TargetAddOptions,
  ) {
    const outcomes = { queued: 0, owned: 0, unknown: 0 }
    let firstId: number | undefined
    for (const rg of releaseGroupIds) {
      const res = await deps.planAlbum({
        artistName: artist.name,
        artistMbid: artist.mbid,
        releaseGroupMbid: rg,
        requestId: options?.requestId,
        requestedByUserId: options?.userId,
      })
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
        const res = await deps.planAlbum({
          artistName: album.artistName,
          artistMbid: album.artistMbid,
          releaseGroupMbid: album.releaseGroupMbid,
          requestId: options?.requestId,
          requestedByUserId: options?.userId,
        })
        if (res.outcome === 'unknown') {
          return fail("Couldn't find this album's tracklist in Apple Music or MusicBrainz")
        }
        return {
          success: true,
          targetType: 'downloader',
          targetId: 0,
          externalId: res.downloadId ?? `owned:${album.releaseGroupMbid}`,
          ...(res.outcome === 'owned' ? { warning: 'Already in your library' } : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async addArtist(artist, options) {
      try {
        const mode = options?.monitorOption ?? 'none'
        if (mode === 'new') {
          await deps.follow(artist, options?.userId)
          return {
            success: true,
            targetType: 'downloader',
            targetId: 0,
            externalId: `artist:${artist.mbid}`,
          }
        }
        // "Selected" with nothing selected (a whole-artist request for an
        // artist whose only releases are singles) means the whole catalog.
        const picked = mode === 'selected' ? (options?.selectedAlbumIds ?? []) : []
        const ids =
          picked.length > 0
            ? picked
            : mode === 'all' || mode === 'selected'
              ? (await deps.studioAlbums(artist.mbid)).map((a) => a.id)
              : []
        if ((mode === 'all' || mode === 'selected') && ids.length === 0) {
          return fail('MusicBrainz lists no releases for this artist yet')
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
          externalId: `artist:${artist.mbid}`,
          ...(notes.length ? { warning: `${outcomes.queued} queued; ${notes.join(', ')}` } : {}),
          ...(ids.length > 0 && outcomes.queued + outcomes.owned === 0
            ? { error: 'None of the albums could be found in a catalog' }
            : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async removeArtist(externalId) {
      const mbid = String(externalId).replace(/^artist:/, '')
      await deps.unfollow(mbid)
      const n = await deps.cancelArtistDownloads(mbid)
      return {
        success: true,
        targetType: 'downloader',
        targetId: 0,
        ...(n ? { warning: `stopped ${n} download(s)` } : {}),
      }
    },

    async unmonitorAlbum(externalId) {
      const id = Number(externalId)
      if (Number.isFinite(id)) await deps.cancelDownload(id)
      return { success: true, targetType: 'downloader', targetId: 0 }
    },

    testConnection: deps.testConnection,
  }
}
