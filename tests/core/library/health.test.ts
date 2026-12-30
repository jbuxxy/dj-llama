import { describe, expect, it, vi } from 'vitest'
import { type FolderHealthDeps, LibraryHealthService } from '@/core/library/health'
import type { HealthCheckResult, LibraryHealthState, LibraryStats } from '@/core/library/types'

const STATS: LibraryStats = {
  totalArtists: 3,
  totalAlbums: 5,
  genreDistribution: [{ genre: 'Rock', count: 2 }],
  rootFolders: [{ path: '/music', freeSpace: 1000 }],
}

function folder(overrides: Partial<FolderHealthDeps> = {}): FolderHealthDeps {
  return {
    failedDownloads: vi.fn(async () => [
      { id: 7, artistName: 'Artist A', title: 'Song', error: 'Not found on any source' },
    ]),
    retryDownload: vi.fn(async () => {}),
    suspectLossless: vi.fn(async () => [
      { id: 11, artistName: 'Artist B', title: 'Track', albumTitle: 'Album' },
    ]),
    missingFiles: vi.fn(async () => []),
    queueUpgrade: vi.fn(async () => {}),
    stats: vi.fn(async () => STATS),
    ...overrides,
  }
}

function service(
  f = folder(),
  stateStore?: ConstructorParameters<typeof LibraryHealthService>[0]['stateStore'],
) {
  return new LibraryHealthService({ folder: f, stateStore })
}

describe('LibraryHealthService', () => {
  it('reports downloads that gave up and fake lossless files', async () => {
    const results = await service().runChecks()
    expect(results.map((r) => r.id)).toEqual(['failed-downloads', 'fake-lossless'])
    const failed = results[0] as HealthCheckResult
    expect(failed.items[0]).toMatchObject({
      artistName: 'Artist A',
      detail: 'Song: Not found on any source',
      downloadId: 7,
    })
    const fakes = results[1] as HealthCheckResult
    expect(fakes.items[0]).toMatchObject({ detail: 'Track (Album)', trackId: 11 })
  })

  it('leaves out checks with nothing to report', async () => {
    const results = await service(
      folder({ failedDownloads: vi.fn(async () => []), suspectLossless: vi.fn(async () => []) }),
    ).runChecks()
    expect(results).toEqual([])
  })

  it('persists the snapshot and exposes it via getState', async () => {
    let saved: LibraryHealthState | null = null
    const store = {
      get: vi.fn(async () => saved),
      markScanStarted: vi.fn(async () => {}),
      save: vi.fn(
        async (input: {
          checks: HealthCheckResult[]
          lastCompletedAt: Date
          lastError: string | null
        }) => {
          saved = { ...input, lastStartedAt: null }
        },
      ),
    }
    const s = service(folder(), store)
    expect(s.getLastResults()).toBeNull()
    await s.runChecks()
    expect(store.save).toHaveBeenCalledTimes(1)
    expect((await s.getState())?.checks).toHaveLength(2)
    expect(s.getLastResults()).toHaveLength(2)
  })

  it('fixes each item: retries the download, queues a genuine copy', async () => {
    const f = folder()
    const s = service(f)
    await s.runChecks()
    const retried = await s.fixCheck('failed-downloads')
    expect(retried).toMatchObject({ total: 1, completed: 1, failed: 0, status: 'completed' })
    expect(f.retryDownload).toHaveBeenCalledWith(7)
    await s.fixCheck('fake-lossless')
    expect(f.queueUpgrade).toHaveBeenCalledWith(11)
  })

  it('counts failures when a fix throws', async () => {
    const f = folder({
      retryDownload: vi.fn(async () => {
        throw new Error('gone')
      }),
    })
    const s = service(f)
    await s.runChecks()
    const progress = await s.fixCheck('failed-downloads')
    expect(progress).toMatchObject({ failed: 1, status: 'failed' })
    expect(progress.errors[0]).toContain('gone')
  })

  it('returns a completed fix with zero items before any scan', async () => {
    const progress = await service().fixCheck('failed-downloads')
    expect(progress).toMatchObject({ total: 0, completed: 0, status: 'completed' })
  })

  it('reads stats from the music folder and memoizes them until the next scan', async () => {
    const f = folder()
    const s = service(f)
    expect(await s.getStats()).toEqual(STATS)
    await s.getStats()
    expect(f.stats).toHaveBeenCalledTimes(1)
    await s.runChecks()
    await s.getStats()
    expect(f.stats).toHaveBeenCalledTimes(2)
  })
})
