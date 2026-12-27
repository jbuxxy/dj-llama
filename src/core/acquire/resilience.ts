import { readdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceCandidate, SourceId } from './types'

// Failure handling for the built-in downloader -- everything here exists so
// a download never ends up silently stuck ("dispatched" forever, the same
// bad release retried).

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
const BOT_CHECK_SIDELINE_MS = 6 * HOUR
/** A connection test can fail because this machine is busy, so one alone isn't an outage. */
const CONCLUSIVE_FAILED_CHECKS = 2
const AUTH_ERROR = /ARL is invalid|expired|unauthori[sz]ed|HTTP 401|HTTP 403|login/i

/**
 * The source refused a download until someone proves they're human. Nothing is
 * wrong with the song, and asking again right away only makes it worse: the
 * source is left alone for a few hours and the same copy is tried again.
 */
export class BotCheckError extends Error {
  constructor(sourceName: string) {
    super(`${sourceName} is asking for a bot check`)
    this.name = 'BotCheckError'
  }
}

export type SourceHealthState = {
  ok: boolean
  consecutiveFailures: number
  lastError?: string
  sidelinedUntil?: string
  /** Needs a person (e.g. paste a fresh Deezer ARL) -- not just a blip. */
  needsAttention?: boolean
  /** When it first started failing (this run of failures). */
  since?: string
  /** Last periodic connection check, pass or fail. */
  lastCheckedAt?: string
  /** Connection checks failed in a row. */
  failedChecks?: number
  /** Refusing downloads with a bot check; only a finished download clears it. */
  botCheck?: boolean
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
      const { lastCheckedAt, failedChecks, ...prev } = get(id)
      // Searching works fine during a bot check; downloading is what's refused.
      if (prev.botCheck) return
      state.set(id, { ok: true, consecutiveFailures: 0, lastCheckedAt, failedChecks })
    },
    /** A download came through, so a bot check is over. */
    recordDownloaded(id: SourceId) {
      if (get(id).botCheck) state.delete(id)
    },
    /** Leaves the source alone for a few hours. */
    recordBotCheck(id: SourceId, error: string) {
      const prev = get(id)
      const at = new Date(now()).toISOString()
      state.set(id, {
        ok: false,
        botCheck: true,
        consecutiveFailures: prev.consecutiveFailures + 1,
        lastError: error,
        since: prev.botCheck ? (prev.since ?? at) : at,
        lastCheckedAt: prev.lastCheckedAt,
        sidelinedUntil: new Date(now() + BOT_CHECK_SIDELINE_MS).toISOString(),
      })
    },
    /**
     * `checked`: the failure came from a direct connection test. The second in
     * a row is conclusive -- sideline then, rather than after three searches.
     */
    recordFailure(id: SourceId, error: string, opts: { checked?: boolean } = {}) {
      const prev = get(id)
      // Already paused. Once the pause is over, a different failure counts as usual.
      if (prev.botCheck && Date.parse(prev.sidelinedUntil ?? '') > now()) return
      const failures = prev.consecutiveFailures + 1
      const failedChecks = (prev.failedChecks ?? 0) + (opts.checked ? 1 : 0)
      const auth = AUTH_ERROR.test(error)
      const sideline =
        auth ||
        (opts.checked && failedChecks >= CONCLUSIVE_FAILED_CHECKS) ||
        failures >= SIDELINE_AFTER_FAILURES
      state.set(id, {
        ok: false,
        consecutiveFailures: failures,
        failedChecks,
        lastError: error,
        needsAttention: auth || prev.needsAttention,
        since:
          prev.ok === false
            ? (prev.since ?? new Date(now()).toISOString())
            : new Date(now()).toISOString(),
        lastCheckedAt: opts.checked ? new Date(now()).toISOString() : prev.lastCheckedAt,
        sidelinedUntil: sideline
          ? new Date(now() + (auth ? AUTH_SIDELINE_MS : SIDELINE_MS)).toISOString()
          : prev.sidelinedUntil,
      })
    },
    /** A periodic connection test passed: clear any failure state. */
    recordCheckPassed(id: SourceId) {
      const lastCheckedAt = new Date(now()).toISOString()
      const prev = get(id)
      // The test only searches, which a bot check doesn't stop.
      if (prev.botCheck) state.set(id, { ...prev, lastCheckedAt })
      else state.set(id, { ok: true, consecutiveFailures: 0, lastCheckedAt })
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

/**
 * Whether a source is in a state a person should hear about: it needs them
 * (bad login), it's sidelined, or a connection test just failed. A single
 * failed search on its own is a blip, not an alert.
 */
export function isSourceProblem(h: SourceHealthState, nowMs = Date.now()): boolean {
  if (h.ok) return false
  if (h.needsAttention) return true
  return !!h.sidelinedUntil && Date.parse(h.sidelinedUntil) > nowMs
}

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
