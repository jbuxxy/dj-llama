// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import {
  createPlexPacing,
  PLEX_BACKOFF_MS,
  RESYNC_MAX_WAIT_MS,
  RESYNC_MIN_GAP_MS,
  RESYNC_SETTLE_MS,
  SCAN_BATCH_MS,
} from '@/core/acquire/plex-pacing'

const MIN = 60_000

let scan: Mock<(section: string, folder: string) => Promise<void>>
let resync: Mock<(playlistId: number) => Promise<void>>
let healthy: Mock<() => Promise<boolean>>
let logs: string[]
let pacing: ReturnType<typeof createPlexPacing>

beforeEach(() => {
  vi.useFakeTimers()
  scan = vi.fn(async () => {})
  resync = vi.fn(async () => {})
  healthy = vi.fn(async () => true)
  logs = []
  pacing = createPlexPacing({
    scan,
    resync,
    healthy,
    now: () => Date.now(),
    log: (m) => logs.push(m),
  })
})
afterEach(() => {
  pacing.stop()
  vi.useRealTimers()
})

describe('Plex scan batching', () => {
  it('collects folders and scans each once per batch', async () => {
    pacing.queueScan('4', '/data/music/Blur/Parklife')
    pacing.queueScan('4', '/data/music/Blur/Parklife')
    pacing.queueScan('4', '/data/music/Blur/Leisure')
    expect(scan).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SCAN_BATCH_MS)
    expect(scan.mock.calls).toEqual([
      ['4', '/data/music/Blur/Parklife'],
      ['4', '/data/music/Blur/Leisure'],
    ])
    await vi.advanceTimersByTimeAsync(SCAN_BATCH_MS * 3)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('stops at the first failure, backs off, and keeps the rest for later', async () => {
    scan.mockRejectedValueOnce(new Error('503'))
    pacing.queueScan('4', '/a')
    pacing.queueScan('4', '/b')
    await vi.advanceTimersByTimeAsync(SCAN_BATCH_MS)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(pacing.isBackingOff()).toBe(true)
    expect(logs[0]).toMatch(/pausing/)

    await vi.advanceTimersByTimeAsync(PLEX_BACKOFF_MS - 1_000)
    expect(scan).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(scan.mock.calls.slice(1)).toEqual([
      ['4', '/a'],
      ['4', '/b'],
    ])
  })

  it('waits while Plex fails its health check', async () => {
    healthy.mockResolvedValueOnce(false)
    pacing.queueScan('4', '/a')
    await vi.advanceTimersByTimeAsync(SCAN_BATCH_MS)
    expect(scan).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(PLEX_BACKOFF_MS)
    expect(scan).toHaveBeenCalledWith('4', '/a')
  })
})

describe('playlist re-syncs', () => {
  it('waits for a burst of imports to settle, then re-syncs once', async () => {
    pacing.scheduleResync(7)
    await vi.advanceTimersByTimeAsync(MIN)
    pacing.scheduleResync(7)
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS - 1)
    expect(resync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(resync).toHaveBeenCalledTimes(1)
  })

  it('is not postponed forever by a steady trickle', async () => {
    for (let t = 0; t < RESYNC_MAX_WAIT_MS + 5 * MIN; t += MIN) {
      pacing.scheduleResync(7)
      await vi.advanceTimersByTimeAsync(MIN)
    }
    expect(resync).toHaveBeenCalledTimes(1)
  })

  it('re-syncs a playlist at most once per gap, but other playlists independently', async () => {
    pacing.scheduleResync(7)
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS)
    expect(resync).toHaveBeenCalledTimes(1)

    pacing.scheduleResync(7)
    pacing.scheduleResync(8)
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS)
    expect(resync.mock.calls).toEqual([[7], [8]])

    await vi.advanceTimersByTimeAsync(RESYNC_MIN_GAP_MS - RESYNC_SETTLE_MS)
    expect(resync.mock.calls).toEqual([[7], [8], [7]])
  })

  it('holds re-syncs while Plex is backing off, and logs a failed one', async () => {
    healthy.mockResolvedValueOnce(false)
    resync.mockRejectedValueOnce(new Error('boom'))
    pacing.scheduleResync(7)
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS)
    expect(resync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(PLEX_BACKOFF_MS)
    expect(resync).toHaveBeenCalledWith(7)
    expect(logs.some((l) => l.includes('re-sync failed: boom'))).toBe(true)
  })
})
