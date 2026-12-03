import { errMsg } from '@/core/validation'

// What the downloader asks of Plex after an import: a partial scan of each new
// album folder, and later a re-sync of the playlist the songs were for. On the
// first production run (2026-12-03) about 60 albums arrived at once and
// overlapped the 05:00 playlist run. One scan per album plus overlapping
// re-syncs kept Plex answering 503s and timeouts for most of an hour. This
// paces it:
//  - folder scans are collected and sent in batches, one at a time;
//  - a playlist is re-synced at most once per RESYNC_MIN_GAP_MS;
//  - when Plex fails a scan or a health ping, everything waits PLEX_BACKOFF_MS.

export const SCAN_BATCH_MS = 2 * 60_000
/** Longer than a scan batch, so the songs are indexed before the re-sync looks for them. */
export const RESYNC_SETTLE_MS = 3 * 60_000
/** A steady trickle of imports doesn't postpone a re-sync past this. */
export const RESYNC_MAX_WAIT_MS = 10 * 60_000
export const RESYNC_MIN_GAP_MS = 30 * 60_000
export const PLEX_BACKOFF_MS = 10 * 60_000

export type PlexPacingDeps = {
  scan: (sectionKey: string, folder: string) => Promise<void>
  resync: (playlistId: number) => Promise<void>
  /** Cheap check that Plex is answering promptly. */
  healthy: () => Promise<boolean>
  now?: () => number
  log?: (msg: string) => void
}

export function createPlexPacing(deps: PlexPacingDeps) {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((m: string) => console.warn(`[downloader] ${m}`))
  let backoffUntil = 0

  function backOff(why: string) {
    if (now() >= backoffUntil) {
      log(`Plex is struggling (${why}); pausing scans and playlist re-syncs for 10 minutes`)
    }
    backoffUntil = now() + PLEX_BACKOFF_MS
  }

  async function plexOk(): Promise<boolean> {
    if (now() < backoffUntil) return false
    const ok = await deps.healthy().catch(() => false)
    if (!ok) backOff('slow or not answering')
    return ok
  }

  // --- folder scans -------------------------------------------------------
  const pendingScans = new Map<string, [string, string]>()
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let flushing = false

  function armScans(delay: number) {
    if (scanTimer || pendingScans.size === 0) return
    scanTimer = setTimeout(() => {
      scanTimer = null
      void flushScans()
    }, delay)
  }

  const retryDelay = () => Math.max(backoffUntil - now(), SCAN_BATCH_MS)

  async function flushScans() {
    if (flushing) return armScans(SCAN_BATCH_MS)
    if (!(await plexOk())) return armScans(retryDelay())
    flushing = true
    try {
      for (const [key, [section, folder]] of [...pendingScans]) {
        try {
          await deps.scan(section, folder)
          pendingScans.delete(key)
        } catch (err) {
          // Left in the batch for the next try.
          backOff(`scan of ${folder} failed: ${errMsg(err)}`)
          break
        }
      }
    } finally {
      flushing = false
    }
    armScans(retryDelay())
  }

  // --- playlist re-syncs --------------------------------------------------
  const lastResync = new Map<number, number>()
  const pendingResyncs = new Map<
    number,
    { firstAt: number; timer: ReturnType<typeof setTimeout> }
  >()

  function scheduleResync(playlistId: number) {
    const t = now()
    const existing = pendingResyncs.get(playlistId)
    if (existing) clearTimeout(existing.timer)
    const firstAt = existing?.firstAt ?? t
    const due = Math.max(
      Math.min(t + RESYNC_SETTLE_MS, firstAt + RESYNC_MAX_WAIT_MS),
      (lastResync.get(playlistId) ?? Number.NEGATIVE_INFINITY) + RESYNC_MIN_GAP_MS,
      backoffUntil,
    )
    pendingResyncs.set(playlistId, {
      firstAt,
      timer: setTimeout(() => void runResync(playlistId), Math.max(0, due - t)),
    })
  }

  async function runResync(playlistId: number) {
    pendingResyncs.delete(playlistId)
    if (!(await plexOk())) return scheduleResync(playlistId)
    lastResync.set(playlistId, now())
    await deps
      .resync(playlistId)
      .catch((err) => log(`playlist ${playlistId} re-sync failed: ${errMsg(err)}`))
  }

  return {
    queueScan(sectionKey: string, folder: string) {
      pendingScans.set(`${sectionKey}\0${folder}`, [sectionKey, folder])
      armScans(SCAN_BATCH_MS)
    },
    scheduleResync,
    isBackingOff: () => now() < backoffUntil,
    stop() {
      if (scanTimer) clearTimeout(scanTimer)
      scanTimer = null
      for (const r of pendingResyncs.values()) clearTimeout(r.timer)
      pendingResyncs.clear()
    },
  }
}
