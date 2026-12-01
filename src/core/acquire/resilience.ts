import { readdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceCandidate, SourceId } from './types'

// Failure handling for the built-in downloader -- everything here exists so
// a download never ends up silently stuck the way Lidarr requests did
// (monitoring flipped off, "dispatched" forever, the same bad release retried).

// ---------------------------------------------------------------- retries

const MIN = 60_000
const HOUR = 60 * MIN
// Quick retries first (transient peer/network trouble), then a weekly
// re-check forever: a song nobody has today often appears later (new
// releases reach Deezer/Soulseek days after Apple lists them).
const SCHEDULE_MS = [30 * MIN, 1 * HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 16 * HOUR]
const WEEKLY_MS = 7 * 24 * HOUR

export function nextRetryAt(attempts: number, now = Date.now()): Date {
  const i = Math.max(0, attempts - 1)
  return new Date(now + (SCHEDULE_MS[i] ?? WEEKLY_MS))
}

// ---------------------------------------------------------------- blocklist

/**
 * A stable identity for a candidate, so one that already failed (corrupt
 * file, wrong song, stalled peer) is never picked again for that download.
 */
export function candidateKey(c: SourceCandidate): string {
  const r = c.ref as Record<string, unknown>
  if (c.source === 'soulseek') {
    const files = (r.files as Array<{ filename: string }> | undefined) ?? []
    return `soulseek:${r.username}:${files[0]?.filename ?? ''}`
  }
  if (c.source === 'youtube') {
    const videos = (r.videos as Array<{ videoId: string }> | undefined) ?? []
    return `youtube:${videos.map((v) => v.videoId).join(',')}`
  }
  if (c.source === 'deezer') {
    return `deezer:${r.albumId ?? ''}:${((r.trackIds as number[] | undefined) ?? []).join(',')}`
  }
  return `${c.source}:${JSON.stringify(r)}`
}

// ---------------------------------------------------------------- source health

const SIDELINE_AFTER_FAILURES = 3
const SIDELINE_MS = 30 * MIN
const AUTH_SIDELINE_MS = 6 * HOUR
const AUTH_ERROR = /ARL is invalid|expired|unauthori[sz]ed|HTTP 401|HTTP 403|login/i

export type SourceHealthState = {
  ok: boolean
  consecutiveFailures: number
  lastError?: string
  sidelinedUntil?: string
  /** Needs a person (e.g. paste a fresh Deezer ARL) -- not just a blip. */
  needsAttention?: boolean
}

/**
 * Circuit breaker per source: three failures in a row (or one login/auth
 * failure) sidelines that source for a while so downloads keep flowing
 * through the others instead of every search failing on the broken one.
 */
export function createSourceHealth(now: () => number = Date.now) {
  const state = new Map<SourceId, SourceHealthState>()

  function get(id: SourceId): SourceHealthState {
    return state.get(id) ?? { ok: true, consecutiveFailures: 0 }
  }

  return {
    isSidelined(id: SourceId): boolean {
      const s = get(id)
      return !!s.sidelinedUntil && Date.parse(s.sidelinedUntil) > now()
    },
    recordSuccess(id: SourceId) {
      state.set(id, { ok: true, consecutiveFailures: 0 })
    },
    recordFailure(id: SourceId, error: string) {
      const prev = get(id)
      const failures = prev.consecutiveFailures + 1
      const auth = AUTH_ERROR.test(error)
      const sideline = auth || failures >= SIDELINE_AFTER_FAILURES
      state.set(id, {
        ok: false,
        consecutiveFailures: failures,
        lastError: error,
        needsAttention: auth || prev.needsAttention,
        sidelinedUntil: sideline
          ? new Date(now() + (auth ? AUTH_SIDELINE_MS : SIDELINE_MS)).toISOString()
          : prev.sidelinedUntil,
      })
    },
    /** Clear a sideline early, e.g. after an admin pastes a new ARL. */
    reset(id?: SourceId) {
      if (id) state.delete(id)
      else state.clear()
    },
    snapshot(): Record<string, SourceHealthState> {
      return Object.fromEntries(state)
    },
  }
}

export type SourceHealth = ReturnType<typeof createSourceHealth>

// ---------------------------------------------------------------- disk + temp

/** Free bytes on the filesystem holding `dir`, or null when it can't be read. */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

/** Remove leftover per-download scratch folders (all in-flight rows are requeued at boot anyway). */
export async function cleanWorkRoot(workRoot: string): Promise<number> {
  const entries = await readdir(workRoot).catch(() => [] as string[])
  const stale = entries.filter((e) => e.startsWith('download-'))
  await Promise.all(stale.map((e) => rm(join(workRoot, e), { recursive: true, force: true })))
  return stale.length
}
