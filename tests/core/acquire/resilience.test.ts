// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { candidateKey, createSourceHealth, nextRetryAt } from '@/core/acquire/resilience'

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
