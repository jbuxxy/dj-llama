import { realMbid } from '@/core/catalog/artist-id'
import { isCatalogId } from '@/core/catalog/ids'
import { errMsg } from '@/core/validation'
import type { DestinationTarget, TargetAddOptions, TargetResult } from './types'

// The built-in downloader as a request target: album requests and
// recommendation approvals queue the album itself. Artist approvals take a
// monitor option:
//   none      -> nothing to fetch (discovery only)
//   selected  -> those albums (also what "popular" resolves to)
//   all       -> every studio album and EP
//   new       -> follow the artist; releases after today are fetched
//   new_ask   -> follow the artist; each new release waits for an admin's OK

type PlanResult = {
  outcome: string
  downloadId?: number
  albumTitle?: string
  /** Owned, but the file can't be found right now. */
  missing?: boolean
}

export const OWNED_BUT_MISSING =
  'In your library, but its file is missing. It comes back with its drive, or use Library > Missing > Download again.'

type ArtistRef = { mbid: string; name: string; catalogId?: string }

export type DownloaderTargetDeps = {
  /** An album named only by artist and title (requests and picks from before catalog ids). */
  planAlbumByTitle: (req: {
    artistName: string
    title: string
    artistMbid?: string
    requestId?: number | null
    requestedByUserId?: number | null
    /** A person asked for this very album: songs deleted before come back too. */
    again?: boolean
  }) => Promise<PlanResult>
  /** An album named by catalog id ("apple:123") -- everything from Search. */
  planCatalogAlbum: (req: {
    catalogAlbumId: string
    artistMbid?: string
    requestId?: number | null
    requestedByUserId?: number | null
    /** A person asked for this very album: songs deleted before come back too. */
    again?: boolean
  }) => Promise<PlanResult>
  /** Studio albums and EPs of an artist from Apple Music (its singles when it has neither). */
  studioAlbums: (artist: ArtistRef) => Promise<Array<{ catalogAlbumId: string; title: string }>>
  follow: (
    artist: ArtistRef,
    userId?: number,
    opts?: { newReleases: 'auto' | 'ask' },
  ) => Promise<void>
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

  // Ids are catalog ids ("apple:123"); anything else can't be fetched.
  async function queueAlbums(
    artist: ArtistRef,
    albumIds: string[],
    options: TargetAddOptions | undefined,
    again: boolean,
  ) {
    const outcomes = { queued: 0, owned: 0, removed: 0, unknown: 0 }
    let firstId: number | undefined
    for (const id of albumIds) {
      const ctx = {
        artistMbid: realMbid(artist.mbid),
        requestId: options?.requestId,
        requestedByUserId: options?.userId,
        again,
      }
      const res = isCatalogId(id)
        ? await deps.planCatalogAlbum({ ...ctx, catalogAlbumId: id })
        : { outcome: 'unknown' }
      if (res.outcome === 'queued' || res.outcome === 'already-queued') {
        outcomes.queued++
        firstId ??= res.downloadId
      } else if (res.outcome === 'owned') outcomes.owned++
      else if (res.outcome === 'unmonitored') outcomes.removed++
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
          again: !options?.automatic,
        }
        const byTitle = () =>
          album.title
            ? deps.planAlbumByTitle({ ...ctx, artistName: album.artistName, title: album.title })
            : Promise.resolve({ outcome: 'unknown' })
        let res: PlanResult
        if (album.catalogAlbumId) {
          // The id's own service may be sitting out a rate limit or have
          // dropped the album; the same record by name elsewhere will do.
          try {
            res = await deps.planCatalogAlbum({ ...ctx, catalogAlbumId: album.catalogAlbumId })
          } catch (err) {
            if (!album.title) throw err
            res = { outcome: 'unknown' }
          }
          if (res.outcome === 'unknown') res = await byTitle()
        } else {
          res = await byTitle()
        }
        if (res.outcome === 'unknown') return fail("Couldn't find this album anywhere")
        return {
          success: true,
          targetType: 'downloader',
          targetId: 0,
          externalId: res.downloadId ?? `owned:${album.catalogAlbumId ?? album.releaseGroupMbid}`,
          ...(res.outcome === 'owned'
            ? { warning: res.missing ? OWNED_BUT_MISSING : 'Already in your library' }
            : {}),
          ...(res.outcome === 'unmonitored' ? { warning: 'Deleted before, so left alone' } : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async addArtist(artist, options) {
      try {
        const mode = options?.monitorOption ?? 'none'
        const key = artist.mbid || artist.catalogId || artist.name
        if (mode === 'new' || mode === 'new_ask') {
          await deps.follow(artist, options?.userId, {
            newReleases: mode === 'new' ? 'auto' : 'ask',
          })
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
        const { outcomes } = await queueAlbums(
          artist,
          ids,
          options,
          picked.length > 0 && !options?.automatic,
        )
        const settled = outcomes.queued + outcomes.owned + outcomes.removed
        const notes = [
          outcomes.owned ? `${outcomes.owned} already owned` : null,
          outcomes.removed ? `${outcomes.removed} deleted before, so left alone` : null,
          outcomes.unknown ? `${outcomes.unknown} not found in any catalog` : null,
        ].filter(Boolean)
        return {
          success: ids.length === 0 || settled > 0,
          targetType: 'downloader',
          targetId: 0,
          externalId: `artist:${key}|${artist.name}`,
          ...(notes.length ? { warning: `${outcomes.queued} queued; ${notes.join(', ')}` } : {}),
          ...(ids.length > 0 && settled === 0
            ? { error: 'None of the albums could be found in a catalog' }
            : {}),
        }
      } catch (err) {
        return fail(errMsg(err))
      }
    },

    async cancelArtist(externalId, options) {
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

    async cancelAlbum(externalId, options) {
      const id = Number(externalId)
      if (Number.isFinite(id)) await deps.cancelDownload(id, options?.requestId)
      return { success: true, targetType: 'downloader', targetId: 0 }
    },

    testConnection: deps.testConnection,
  }
}
