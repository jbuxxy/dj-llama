import { SpotifyNotFoundError } from '@/core/clients/spotify'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
// Spotify may just be having a bad day: tried daily at first, then weekly.
const DAILY_FOR_MS = 3 * DAY_MS

export const SOURCE_GONE_MESSAGE = 'This playlist is private or was deleted on Spotify'

export type SourceState = {
  /** Since when the source playlist can't be found. */
  sourceGoneAt: Date | null
  /** Schedules and re-syncs leave it alone until then; Generate doesn't. */
  sourceRetryAt: Date | null
}

/** An hour short of a full day or week, so the daily schedule isn't just missed. */
export function nextSourceTry(goneAt: Date, now: Date): Date {
  const wait = now.getTime() - goneAt.getTime() < DAILY_FOR_MS ? DAY_MS : 7 * DAY_MS
  return new Date(now.getTime() + wait - HOUR_MS)
}

/** Fetches an import's source playlist, keeping note of whether it's still there. */
export async function fetchWatched<T>(
  state: SourceState,
  fetch: () => Promise<T>,
  save: (state: SourceState) => Promise<unknown>,
  now = new Date(),
): Promise<T> {
  let fetched: T
  try {
    fetched = await fetch()
  } catch (err) {
    if (!(err instanceof SpotifyNotFoundError)) throw err
    const sourceGoneAt = state.sourceGoneAt ?? now
    await save({ sourceGoneAt, sourceRetryAt: nextSourceTry(sourceGoneAt, now) })
    throw new Error(SOURCE_GONE_MESSAGE)
  }
  if (state.sourceGoneAt) await save({ sourceGoneAt: null, sourceRetryAt: null })
  return fetched
}
