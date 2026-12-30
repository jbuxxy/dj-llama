import { stat } from 'node:fs/promises'
import { Cron } from 'croner'
import { isMaintenance } from '@/core/ops/maintenance'
import type { SyncOrchestrator } from './sync'

export type LibrarySchedulerDeps = {
  intervalHours: number
  orchestrator: SyncOrchestrator
  listUserIds: () => Promise<number[]>
  // Re-checks this user's pending/dispatched requests and added
  // recommendations against the library rows the sync above just refreshed,
  // stamping libraryConfirmedAt on anything that's now actually present.
  // Previously this only ever ran from the Plex webhook path (which needs
  // Plex Pass), so an admin without it -- or whose library grew via a plain
  // download rather than a Plex scan -- never got "in library"
  // reflected on their requests page. Optional so tests/callers that don't
  // care about fulfillment tracking don't need to stub it.
  reconcileFulfillment?: (userId: number) => Promise<void>
}

/**
 * Build a cron pattern from an integer-hours interval.
 *
 * - < 1h → fall back to every-5-minutes (defensive; settings stores integer hours)
 * - 1-23h → "at minute 0 of every N hours" (`0 * / N * * *`)
 * - >= 24h → capped to 23h (croner rejects step values >= 24 in the hours field)
 */
function buildCronPattern(intervalHours: number): string {
  if (intervalHours < 1) return '*/5 * * * *'
  const hours = Math.min(23, Math.round(intervalHours))
  return `0 */${hours} * * *`
}

/**
 * Background library sync scheduler. Joins the existing schedulers
 * (pipeline, subscription, playlist, stuck detector) in src/index.ts.
 *
 * Each tick:
 *  1. syncGlobal() once (the music folder)
 *  2. syncForUser(uid) for each user (handles Plex/Jellyfin)
 *
 * Per-source coalescing in the orchestrator gracefully skips fresh sources,
 * so a tick is cheap when nothing is stale.
 *
 * The interval is captured at construction time; runtime settings changes
 * require a restart to take effect. This matches the other schedulers in the
 * codebase (SubscriptionScheduler, PlaylistScheduler).
 */
export function startLibrarySyncScheduler(deps: LibrarySchedulerDeps): Cron {
  const pattern = buildCronPattern(deps.intervalHours)
  console.log(
    `[library-sync-scheduler] started, interval=${deps.intervalHours}h, pattern="${pattern}"`,
  )
  const cron = new Cron(pattern, async () => {
    if (isMaintenance()) {
      console.log('[library-sync-scheduler] tick skipped: maintenance in progress')
      return
    }
    try {
      await deps.orchestrator.syncGlobal()
      const users = await deps.listUserIds()
      for (const uid of users) {
        await deps.orchestrator.syncForUser(uid)
        try {
          await deps.reconcileFulfillment?.(uid)
        } catch (err: unknown) {
          console.error(
            `[library-sync-scheduler] fulfillment reconciliation failed for user ${uid}:`,
            err,
          )
        }
      }
    } catch (err: unknown) {
      console.error('[library-sync-scheduler] tick failed:', err)
    }
  })
  return cron
}

const RECHECK_SAMPLE = 50

/** Looks whether missing songs are back, or a deletion in Plex can be settled. True = scanned. */
export async function recheckMissing(deps: {
  listWaiting: () => Promise<Array<{ path: string; plexGoneAt: Date | null }>>
  scan: () => Promise<unknown>
}): Promise<boolean> {
  const waiting = await deps.listWaiting()
  if (waiting.length === 0) return false
  let due = waiting.some((w) => w.plexGoneAt)
  // A few at random: drives come back one at a time.
  const pool = waiting.map((w) => w.path)
  for (let i = 0; !due && i < RECHECK_SAMPLE && pool.length > 0; i++) {
    const [path] = pool.splice(Math.floor(Math.random() * pool.length), 1)
    due = await stat(path as string).then(
      () => true,
      () => false,
    )
  }
  if (due) await deps.scan()
  return due
}

export function startMissingRecheck(deps: Parameters<typeof recheckMissing>[0]): Cron {
  return new Cron('*/10 * * * *', { protect: true }, async () => {
    if (isMaintenance()) return
    await recheckMissing(deps).catch((err) =>
      console.error('[library-sync-scheduler] looking for missing songs failed:', err),
    )
  })
}
