import type { Database } from '@/db'
import {
  countPendingPicks,
  expireStalePicks,
  reviveExpiredPicks,
} from '@/db/queries/recommendations'
import type { Preferences } from '@/db/schema'

// Discover holds at most `maxPendingRecommendations` undecided picks. Picks
// nobody decides on expire after `pendingExpiryDays`; once they've been away
// a while, the best of them refill slots freed by decisions or quiet scans.

export type DiscoverQueuePrefs = Pick<
  Preferences,
  'maxPendingRecommendations' | 'pendingExpiryDays'
>

/** Expire stale picks, then how many new picks fit. */
export async function freeDiscoverSlots(
  db: Database,
  userId: number,
  prefs: DiscoverQueuePrefs,
): Promise<number> {
  await expireStalePicks(db, prefs.pendingExpiryDays, userId)
  return Math.max(0, prefs.maxPendingRecommendations - (await countPendingPicks(db, userId)))
}

/** Fill free slots with expired picks that have been away long enough. */
export async function refillDiscover(
  db: Database,
  userId: number,
  prefs: DiscoverQueuePrefs,
): Promise<number> {
  const free = await freeDiscoverSlots(db, userId, prefs)
  return reviveExpiredPicks(db, userId, free, prefs.pendingExpiryDays)
}
