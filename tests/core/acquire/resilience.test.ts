// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  candidateKey,
  createSourceHealth,
  isSourceProblem,
  nextRetryAt,
} from '@/core/acquire/resilience'

describe('nextRetryAt', () => {
  it('retries quickly at first, then weekly forever', () => {
    const now = 0
    expect(nextRetryAt(1, now).getTime()).toBe(30 * 60_000)
    expect(nextRetryAt(6, now).getTime()).toBe(16 * 3_600_000)
    expect(nextRetryAt(7, now).getTime()).toBe(7 * 24 * 3_600_000)
    expect(nextRetryAt(50, now).getTime()).toBe(7 * 24 * 3_600_000)
  })
})

describe('source health', () => {
  it('sidelines a source after three failures in a row, and a success resets it', () => {
    let t = 0
    const h = createSourceHealth(() => t)
    h.recordFailure('soulseek', 'Soulseek search failed (Errored)')
    h.recordFailure('soulseek', 'Soulseek search failed (Errored)')
    expect(h.isSidelined('soulseek')).toBe(false)
    h.recordFailure('soulseek', 'Soulseek search failed (Errored)')
    expect(h.isSidelined('soulseek')).toBe(true)
    t += 31 * 60_000
    expect(h.isSidelined('soulseek')).toBe(false)
    h.recordSuccess('soulseek')
    expect(h.snapshot().soulseek?.consecutiveFailures).toBe(0)
  })

  it('a login failure sidelines immediately and flags it for attention', () => {
    const h = createSourceHealth(() => 0)
    h.recordFailure('deezer', 'Deezer ARL is invalid or expired -- paste a fresh one in Settings')
    expect(h.isSidelined('deezer')).toBe(true)
    expect(h.snapshot().deezer?.needsAttention).toBe(true)
  })
})

describe('candidateKey', () => {
  it('identifies a candidate by peer+file / video / track ids', () => {
    expect(
      candidateKey({
        source: 'soulseek',
        tier: 'high',
        label: '',
        ref: { username: 'u', files: [{ filename: 'a\\b.mp3', size: 1 }] },
      }),
    ).toBe('soulseek:u:a\\b.mp3')
    expect(
      candidateKey({
        source: 'youtube',
        tier: 'standard',
        label: '',
        ref: { videos: [{ videoId: 'x' }] },
      }),
    ).toBe('youtube:x')
  })
})

describe('source alerts', () => {
  it('one failed search is a blip, not an alert', () => {
    const h = createSourceHealth(() => 0)
    h.recordFailure('soulseek', 'timeout')
    expect(isSourceProblem(h.snapshot().soulseek as never, 0)).toBe(false)
  })

  it('a second failed connection test in a row alerts, and records since', () => {
    const h = createSourceHealth(() => 1_000)
    h.recordFailure('soulseek', 'ECONNREFUSED', { checked: true })
    expect(isSourceProblem(h.snapshot().soulseek as never, 1_000)).toBe(false)
    h.recordCheckPassed('soulseek')
    h.recordFailure('soulseek', 'ECONNREFUSED', { checked: true })
    expect(isSourceProblem(h.snapshot().soulseek as never, 1_000)).toBe(false)
    h.recordSuccess('soulseek')
    h.recordFailure('soulseek', 'ECONNREFUSED', { checked: true })
    const s = h.snapshot().soulseek
    expect(s && isSourceProblem(s, 1_000)).toBe(true)
    expect(s?.since).toBe(new Date(1_000).toISOString())
    expect(s?.lastCheckedAt).toBe(new Date(1_000).toISOString())
  })

  it('a bot check pauses the source until a download works, whatever else passes', () => {
    let t = 0
    const h = createSourceHealth(() => t)
    h.recordBotCheck('youtube', 'YouTube is asking for a bot check')
    h.recordCheckPassed('youtube')
    h.recordSuccess('youtube')
    expect(h.isSidelined('youtube')).toBe(true)
    expect(isSourceProblem(h.snapshot().youtube as never, t)).toBe(true)
    t = 6 * 3_600_000 + 1
    expect(h.isSidelined('youtube')).toBe(false)
    h.recordSuccess('youtube')
    expect(h.snapshot().youtube?.botCheck).toBe(true)
    h.recordDownloaded('youtube')
    expect(h.snapshot().youtube).toBeUndefined()
  })

  it('a bad login needs attention', () => {
    const h = createSourceHealth(() => 0)
    h.recordFailure('deezer', 'ARL is invalid')
    const s = h.snapshot().deezer
    expect(s?.needsAttention).toBe(true)
    expect(s && isSourceProblem(s, 0)).toBe(true)
  })

  it('keeps the first failure time across repeats, and a passing check clears it', () => {
    let t = 0
    const h = createSourceHealth(() => t)
    h.recordFailure('usenet', 'down', { checked: true })
    t = 60_000
    h.recordFailure('usenet', 'down', { checked: true })
    expect(h.snapshot().usenet?.since).toBe(new Date(0).toISOString())
    h.recordCheckPassed('usenet')
    const s = h.snapshot().usenet
    expect(s?.ok).toBe(true)
    expect(s && isSourceProblem(s, t)).toBe(false)
  })
})
