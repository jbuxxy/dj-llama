import PQueue from 'p-queue'
import { TtlCache } from '@/core/cache/ttl-cache'
import type { LidarrAlbum, LidarrArtist } from '@/core/clients/lidarr'
import type {
  HealthCheckId,
  HealthCheckItem,
  HealthCheckResult,
  HealthFixProgress,
  LibraryHealthState,
  LibraryStats,
} from '@/core/library/types'
import {
  type AlbumLookupClient,
  isAutoRepairable,
  lidarrAlbumLookup,
  type StuckCandidate,
  stuckInLidarrReason,
} from '@/core/targets/lidarr-stuck'
import { errMsg } from '@/core/validation'

// Only the fields the genre-gap check reads; callers pass full artist rows.
type ArtistCacheEntry = {
  mbid: string
  genres: string[] | null
}

/**
 * The music folder and the built-in downloader, for when Lidarr isn't the
 * download engine: checks and stats come from DJ Llama's own records.
 */
export type FolderHealthDeps = {
  /** Whether Lidarr is the download engine right now (its checks apply). */
  lidarrActive: () => Promise<boolean>
  failedDownloads: () => Promise<
    Array<{ id: number; artistName: string; title: string; error: string | null }>
  >
  retryDownload: (id: number) => Promise<void>
  suspectLossless: () => Promise<
    Array<{ id: number; artistName: string; title: string; albumTitle: string | null }>
  >
  /** Queue a better copy of one file (the upgrade job picks it up). */
  queueUpgrade: (trackId: number) => Promise<void>
  stats: () => Promise<LibraryStats>
}

type HealthServiceDeps = {
  folder?: FolderHealthDeps
  lidarrClient: {
    getArtists: () => Promise<LidarrArtist[]>
    getAlbums: (artistId: number) => Promise<LidarrAlbum[]>
    triggerCommand: (name: string, body?: Record<string, unknown>) => Promise<unknown>
    getRootFolders: () => Promise<Array<{ id: number; path: string; freeSpace: number }>>
    setArtistsMonitored?: (artistIds: number[], monitored: boolean) => Promise<unknown>
    setAlbumsMonitored?: (albumIds: number[], monitored: boolean) => Promise<unknown>
  } & Partial<AlbumLookupClient>
  // Requests DJ Llama sent to Lidarr that haven't reached the library yet --
  // feeds the unsearched-requests check. Omitted = check skipped.
  pendingRequests?: {
    list: () => Promise<
      Array<StuckCandidate & { id: number; artistName: string; albumTitle: string | null }>
    >
  }
  artistCache: {
    getAll: () => Promise<ArtistCacheEntry[]>
  }
  stateStore?: {
    get: () => Promise<LibraryHealthState | null>
    markScanStarted: () => Promise<void>
    save: (input: {
      checks: HealthCheckResult[]
      lastCompletedAt: Date
      lastError: string | null
    }) => Promise<void>
  }
}

// Only problems worth acting on. Dropped (2026-10): duplicate artists (nearly
// always real, distinct same-name artists, and unfixable here), unmonitored
// artists (usually deliberate, and its fix monitored every one at once),
// image and Wikidata gaps (already filled by the image backfill and on-demand
// artist enrichment), and missing metadata (a subset of genre gaps with the
// same fix).
const CHECK_META: Record<
  HealthCheckId,
  { name: string; description: string; severity: 'info' | 'warning' | 'error'; fixable: boolean }
> = {
  'missing-albums': {
    name: 'Missing Album Files',
    description: 'Monitored albums that have no downloaded files yet.',
    severity: 'warning',
    fixable: true,
  },
  'genre-gaps': {
    name: 'Missing Genres',
    description: 'Artists with no genres, so recommendations and genre playlists skip them.',
    severity: 'warning',
    fixable: true,
  },
  'failed-downloads': {
    name: 'Downloads That Gave Up',
    description: 'Music DJ Llama tried every source for and could not get.',
    severity: 'warning',
    fixable: true,
  },
  'fake-lossless': {
    name: 'Fake Lossless Files',
    description:
      'Files labelled lossless that are really re-saved MP3s. Fixing looks for a genuine copy to replace them with.',
    severity: 'warning',
    fixable: true,
  },
  'unsearched-requests': {
    name: 'Requests Lidarr Isn’t Searching',
    description:
      'Requested albums Lidarr left unmonitored (or under an unmonitored artist), so it will never download them.',
    severity: 'error',
    fixable: true,
  },
}

export class LibraryHealthService {
  private deps: HealthServiceDeps
  private cachedResults: HealthCheckResult[] | null = null
  private _scanning = false

  constructor(deps: HealthServiceDeps) {
    this.deps = deps
  }

  get scanning(): boolean {
    return this._scanning
  }

  // startScan - fire-and-forget, returns immediately

  startScan(): void {
    if (this._scanning) return
    this._scanning = true
    void this.deps.stateStore?.markScanStarted().catch((err) => {
      console.error('[library-health] failed to mark scan started:', err)
    })
    this.runChecks()
      .catch((err) => console.error('[library-health] scan failed:', err))
      .finally(() => {
        this._scanning = false
      })
  }

  async runChecks(): Promise<HealthCheckResult[]> {
    // A health scan means the user wants fresh numbers; drop memoized stats.
    this.statsCache.clear()
    if (this.deps.folder && !(await this.deps.folder.lidarrActive())) {
      return this.saveResults(await this.folderChecks(this.deps.folder))
    }
    const [lidarrArtists, cachedArtists] = await Promise.all([
      this.deps.lidarrClient.getArtists(),
      this.deps.artistCache.getAll(),
    ])

    const cachedByMbid = new Map(cachedArtists.map((a) => [a.mbid, a]))

    const monitoredArtists = lidarrArtists.filter((a) => a.monitored)

    const results: HealthCheckResult[] = [
      await this.checkMissingAlbums(monitoredArtists),
      this.checkGenreGaps(lidarrArtists, cachedByMbid),
    ]
    if (this.deps.pendingRequests) {
      results.unshift(await this.checkUnsearchedRequests(lidarrArtists))
    }
    return this.saveResults(results)
  }

  private async saveResults(results: HealthCheckResult[]): Promise<HealthCheckResult[]> {
    this.cachedResults = results
    const lastCompletedAt = new Date()
    await this.deps.stateStore?.save({
      checks: results,
      lastCompletedAt,
      lastError: null,
    })
    return results
  }

  getLastResults(): HealthCheckResult[] | null {
    return this.cachedResults
  }

  async getState(): Promise<LibraryHealthState | null> {
    return (await this.deps.stateStore?.get()) ?? null
  }

  async fixCheck(checkId: HealthCheckId): Promise<HealthFixProgress> {
    const results = this.cachedResults
    const check = results?.find((r) => r.id === checkId)
    const items: HealthCheckItem[] = check?.items ?? []

    const progress: HealthFixProgress = {
      checkId,
      total: items.length,
      completed: 0,
      failed: 0,
      status: 'running',
      errors: [],
    }

    const queue = new PQueue({ concurrency: 1, interval: 1000, intervalCap: 1 })

    for (const item of items) {
      await queue.add(async () => {
        try {
          await this.applyFix(checkId, item)
          progress.completed++
        } catch (err: unknown) {
          progress.failed++
          progress.errors.push(`${item.artistName}: ${errMsg(err)}`)
        }
      })
    }

    await queue.onIdle()

    progress.status = progress.failed === 0 ? 'completed' : 'failed'
    return progress
  }

  // getStats pulls Lidarr's entire artist list (tens of MB / ~30s on a big
  // library) -- memoize briefly so revisiting Library Health is instant.
  private readonly statsCache = new TtlCache<LibraryStats>(5 * 60 * 1000, 1)

  getStats(): Promise<LibraryStats> {
    return this.statsCache.get('stats', () => this.loadStats())
  }

  private async loadStats(): Promise<LibraryStats> {
    if (this.deps.folder && !(await this.deps.folder.lidarrActive())) {
      return this.deps.folder.stats()
    }
    const [lidarrArtists, rootFolders] = await Promise.all([
      this.deps.lidarrClient.getArtists(),
      this.deps.lidarrClient.getRootFolders(),
    ])

    const monitoredCount = lidarrArtists.filter((a) => a.monitored).length

    const genreCounts = new Map<string, number>()
    for (const artist of lidarrArtists) {
      for (const genre of artist.genres ?? []) {
        genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + 1)
      }
    }

    const genreDistribution = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([genre, count]) => ({ genre, count }))

    return {
      totalArtists: lidarrArtists.length,
      totalAlbums: 0,
      monitoredArtists: monitoredCount,
      genreDistribution,
      rootFolders: rootFolders.map(({ path, freeSpace }) => ({ path, freeSpace })),
    }
  }

  // Private: individual checks

  private async checkMissingAlbums(monitoredArtists: LidarrArtist[]): Promise<HealthCheckResult> {
    const meta = CHECK_META['missing-albums']
    const items: HealthCheckItem[] = []

    // Rate-limit album fetches so we don't saturate the event loop or hammer Lidarr
    const queue = new PQueue({ concurrency: 2, interval: 200, intervalCap: 2 })

    for (const artist of monitoredArtists) {
      queue.add(async () => {
        try {
          const albums = await this.deps.lidarrClient.getAlbums(artist.id)
          const missingCount = albums.filter(
            (album) =>
              album.monitored &&
              (album.statistics?.trackFileCount ?? 0) === 0 &&
              (album.statistics?.trackCount ?? 0) > 0,
          ).length

          if (missingCount > 0) {
            items.push({
              artistId: artist.id,
              artistName: artist.artistName,
              mbid: artist.foreignArtistId,
              detail: `${missingCount} monitored album${missingCount === 1 ? '' : 's'} with no files`,
            })
          }
        } catch {
          // skip individual artist failures
        }
      })
    }

    await queue.onIdle()
    return { ...meta, id: 'missing-albums', count: items.length, items }
  }

  // A request recorded as sent to Lidarr whose album or artist Lidarr has
  // since left unmonitored -- see core/targets/lidarr-stuck.ts. Confirmed
  // live (2026-11): Lidarr's post-add refresh silently unmonitored ~100
  // requested albums, which nothing surfaced until playlist songs stayed
  // missing for weeks.
  private async checkUnsearchedRequests(lidarrArtists: LidarrArtist[]): Promise<HealthCheckResult> {
    const meta = CHECK_META['unsearched-requests']
    const items: HealthCheckItem[] = []
    const { getAlbum, getAlbumByForeignId, lookupAlbum } = this.deps.lidarrClient
    if (!getAlbum || !getAlbumByForeignId || !lookupAlbum) {
      return { ...meta, id: 'unsearched-requests', count: 0, items: [] }
    }
    const lookup = lidarrAlbumLookup({ getAlbum, getAlbumByForeignId, lookupAlbum })
    const candidates = (await this.deps.pendingRequests?.list()) ?? []
    const artistsByMbid = new Map(lidarrArtists.map((a) => [a.foreignArtistId, a]))
    const seenAlbums = new Set<number>()
    for (const req of candidates) {
      const found = await stuckInLidarrReason(req, artistsByMbid, lookup)
      if (!found || !isAutoRepairable(found.reason) || !found.artist || !found.album) continue
      if (seenAlbums.has(found.album.id)) continue
      seenAlbums.add(found.album.id)
      items.push({
        artistId: found.artist.id,
        artistName: found.artist.artistName,
        mbid: found.artist.foreignArtistId,
        albumId: found.album.id,
        detail: `${found.album.title} — ${
          found.reason === 'album_unmonitored' ? 'album unmonitored' : 'artist unmonitored'
        }`,
      })
    }
    return { ...meta, id: 'unsearched-requests', count: items.length, items }
  }

  private checkGenreGaps(
    artists: LidarrArtist[],
    cachedByMbid: Map<string, ArtistCacheEntry>,
  ): HealthCheckResult {
    const meta = CHECK_META['genre-gaps']
    const items: HealthCheckItem[] = []

    for (const artist of artists) {
      const lidarrHasGenres = (artist.genres?.length ?? 0) > 0
      const cached = cachedByMbid.get(artist.foreignArtistId)
      const cacheHasGenres = (cached?.genres?.length ?? 0) > 0

      if (!lidarrHasGenres && !cacheHasGenres) {
        items.push({
          artistId: artist.id,
          artistName: artist.artistName,
          mbid: artist.foreignArtistId,
          detail: 'No genre tags',
        })
      }
    }

    return { ...meta, id: 'genre-gaps', count: items.length, items }
  }

  // Private: fix dispatch

  private async folderChecks(folder: FolderHealthDeps): Promise<HealthCheckResult[]> {
    const [failed, fakes] = await Promise.all([folder.failedDownloads(), folder.suspectLossless()])
    const failedMeta = CHECK_META['failed-downloads']
    const fakeMeta = CHECK_META['fake-lossless']
    return [
      {
        ...failedMeta,
        id: 'failed-downloads',
        count: failed.length,
        items: failed.map((d) => ({
          artistId: 0,
          artistName: d.artistName,
          mbid: '',
          detail: d.error ? `${d.title}: ${d.error}` : d.title,
          downloadId: d.id,
        })),
      },
      {
        ...fakeMeta,
        id: 'fake-lossless',
        count: fakes.length,
        items: fakes.map((t) => ({
          artistId: 0,
          artistName: t.artistName,
          mbid: '',
          detail: t.albumTitle ? `${t.title} (${t.albumTitle})` : t.title,
          trackId: t.id,
        })),
      },
    ].filter((r) => r.count > 0) as HealthCheckResult[]
  }

  private async applyFix(checkId: HealthCheckId, item: HealthCheckItem): Promise<void> {
    switch (checkId) {
      case 'failed-downloads':
        if (!this.deps.folder || item.downloadId == null) throw new Error('Nothing to retry')
        await this.deps.folder.retryDownload(item.downloadId)
        break

      case 'fake-lossless':
        if (!this.deps.folder || item.trackId == null) throw new Error('Nothing to replace')
        await this.deps.folder.queueUpgrade(item.trackId)
        break

      case 'genre-gaps':
        await this.deps.lidarrClient.triggerCommand('RefreshArtist', { artistId: item.artistId })
        break

      case 'missing-albums':
        await this.deps.lidarrClient.triggerCommand('ArtistSearch', { artistId: item.artistId })
        break

      case 'unsearched-requests': {
        const { setArtistsMonitored, setAlbumsMonitored, triggerCommand } = this.deps.lidarrClient
        if (!item.albumId || !setArtistsMonitored || !setAlbumsMonitored) {
          throw new Error('Lidarr client cannot change monitoring')
        }
        await setArtistsMonitored([item.artistId], true)
        await setAlbumsMonitored([item.albumId], true)
        await triggerCommand('AlbumSearch', { albumIds: [item.albumId] })
        break
      }
    }
  }
}
