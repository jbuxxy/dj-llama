import PQueue from 'p-queue'
import { TtlCache } from '@/core/cache/ttl-cache'
import type {
  HealthCheckId,
  HealthCheckItem,
  HealthCheckResult,
  HealthFixProgress,
  LibraryHealthState,
  LibraryStats,
} from '@/core/library/types'
import { errMsg } from '@/core/validation'

/** The music folder and the built-in downloader: where checks and stats come from. */
export type FolderHealthDeps = {
  failedDownloads: () => Promise<
    Array<{ id: number; artistName: string; title: string; error: string | null }>
  >
  retryDownload: (id: number) => Promise<void>
  suspectLossless: () => Promise<
    Array<{ id: number; artistName: string; title: string; albumTitle: string | null }>
  >
  /** Songs whose file can't be found. */
  missingFiles: () => Promise<
    Array<{ id: number; artistName: string; title: string; albumTitle: string | null }>
  >
  /** Why automatic downloads are paused, when part of the music is out of reach. */
  trouble?: () => Promise<string | null>
  /** Queue a better copy of one file (the upgrade job picks it up). */
  queueUpgrade: (trackId: number) => Promise<void>
  stats: () => Promise<LibraryStats>
}

type HealthServiceDeps = {
  folder: FolderHealthDeps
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

// Only problems worth acting on.
const CHECK_META: Record<
  HealthCheckId,
  { name: string; description: string; severity: 'info' | 'warning' | 'error'; fixable: boolean }
> = {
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
  'missing-files': {
    name: 'Missing Files',
    description:
      "Songs whose file can't be found, often because a drive is offline. They come back by themselves when the file does. See Library > Missing to download or forget them.",
    severity: 'warning',
    fixable: false,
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
    const { folder } = this.deps
    const [failed, fakes, missing, trouble] = await Promise.all([
      folder.failedDownloads(),
      folder.suspectLossless(),
      folder.missingFiles(),
      folder.trouble?.() ?? null,
    ])
    const results = [
      {
        ...CHECK_META['failed-downloads'],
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
        ...CHECK_META['fake-lossless'],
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
      {
        ...CHECK_META['missing-files'],
        id: 'missing-files',
        ...(trouble
          ? {
              severity: 'error',
              description: `${trouble} Automatic downloads are paused until it's back.`,
            }
          : {}),
        count: missing.length || (trouble ? 1 : 0),
        items: missing.slice(0, 500).map((t) => ({
          artistId: 0,
          artistName: t.artistName,
          mbid: '',
          detail: t.albumTitle ? `${t.title} (${t.albumTitle})` : t.title,
        })),
      },
    ].filter((r) => r.count > 0) as HealthCheckResult[]
    this.cachedResults = results
    await this.deps.stateStore?.save({
      checks: results,
      lastCompletedAt: new Date(),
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
    const check = this.cachedResults?.find((r) => r.id === checkId)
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

  // Reads the whole library_tracks table -- memoize briefly so revisiting
  // Library Health is instant.
  private readonly statsCache = new TtlCache<LibraryStats>(5 * 60 * 1000, 1)

  getStats(): Promise<LibraryStats> {
    return this.statsCache.get('stats', () => this.deps.folder.stats())
  }

  private async applyFix(checkId: HealthCheckId, item: HealthCheckItem): Promise<void> {
    switch (checkId) {
      case 'failed-downloads':
        if (item.downloadId == null) throw new Error('Nothing to retry')
        await this.deps.folder.retryDownload(item.downloadId)
        break
      case 'fake-lossless':
        if (item.trackId == null) throw new Error('Nothing to replace')
        await this.deps.folder.queueUpgrade(item.trackId)
        break
    }
  }
}
