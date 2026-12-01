// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  assertValidRange,
  pickByQuality,
  type QualityRange,
  sourceCanSatisfy,
  tierOf,
} from '@/core/acquire/quality'

// The user's own setup: free Deezer covers most, look elsewhere up to FLAC.
const mine: QualityRange = { minimum: 'standard', preferred: 'standard', maximum: 'lossless' }

const c = (tier: 'standard' | 'high' | 'lossless' | 'hires', sourcePriority: number, id = '') => ({
  tier,
  sourcePriority,
  id,
})

describe('tierOf', () => {
  it('classifies real formats', () => {
    expect(tierOf({ codec: 'mp3', bitrateKbps: 128 })).toBe('standard')
    expect(tierOf({ codec: 'opus', bitrateKbps: 160 })).toBe('standard')
    expect(tierOf({ codec: 'aac', bitrateKbps: 256 })).toBe('high')
    expect(tierOf({ codec: 'mp3', bitrateKbps: 320 })).toBe('high')
    expect(tierOf({ codec: 'flac', bitDepth: 16 })).toBe('lossless')
    expect(tierOf({ codec: 'flac', bitDepth: 24 })).toBe('hires')
    expect(tierOf({ codec: 'mp3', bitrateKbps: 64 })).toBeNull()
  })
})

describe('pickByQuality', () => {
  it('takes free Deezer 128 when preferred is standard', () => {
    expect(pickByQuality([c('standard', 0, 'deezer')], mine)?.id).toBe('deezer')
  })

  it('without Deezer, prefers MP3 320 over FLAC (closer to preferred)', () => {
    const pick = pickByQuality([c('lossless', 1, 'slsk-flac'), c('high', 1, 'slsk-320')], mine)
    expect(pick?.id).toBe('slsk-320')
  })

  it('never goes below the minimum', () => {
    const range: QualityRange = { minimum: 'high', preferred: 'lossless', maximum: 'lossless' }
    expect(pickByQuality([c('standard', 0)], range)).toBeNull()
  })

  it('never goes above the maximum', () => {
    expect(pickByQuality([c('hires', 0)], mine)).toBeNull()
  })

  it('breaks an equal-distance tie toward the higher tier', () => {
    const range: QualityRange = { minimum: 'standard', preferred: 'high', maximum: 'lossless' }
    const pick = pickByQuality([c('standard', 0, 'low'), c('lossless', 2, 'up')], range)
    expect(pick?.id).toBe('up')
  })

  it('breaks a same-tier tie by source priority', () => {
    const pick = pickByQuality([c('standard', 2, 'youtube'), c('standard', 0, 'deezer')], mine)
    expect(pick?.id).toBe('deezer')
  })
})

describe('sourceCanSatisfy', () => {
  it('skips free Deezer when the minimum is above standard', () => {
    const range: QualityRange = { minimum: 'high', preferred: 'lossless', maximum: 'lossless' }
    expect(sourceCanSatisfy(['standard'], range)).toBe(false)
    expect(sourceCanSatisfy(['standard'], mine)).toBe(true)
  })
})

describe('assertValidRange', () => {
  it('rejects preferred outside [min, max]', () => {
    expect(() =>
      assertValidRange({ minimum: 'high', preferred: 'standard', maximum: 'lossless' }),
    ).toThrow()
    expect(() => assertValidRange(mine)).not.toThrow()
  })
})
