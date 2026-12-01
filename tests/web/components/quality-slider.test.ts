// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { moveHandle } from '@/web/components/downloader/quality-slider'

const v = { minimum: 'standard', preferred: 'high', maximum: 'lossless' } as const

describe('moveHandle', () => {
  it('pushes preferred and maximum up when minimum passes them', () => {
    expect(moveHandle(v, 'minimum', 3)).toEqual({
      minimum: 'hires',
      preferred: 'hires',
      maximum: 'hires',
    })
  })

  it('pulls preferred and minimum down when maximum drops below them', () => {
    expect(moveHandle(v, 'maximum', 0)).toEqual({
      minimum: 'standard',
      preferred: 'standard',
      maximum: 'standard',
    })
  })

  it('moving preferred stretches the range around it', () => {
    expect(moveHandle(v, 'preferred', 3)).toEqual({
      minimum: 'standard',
      preferred: 'hires',
      maximum: 'hires',
    })
    expect(moveHandle(v, 'preferred', 0)).toEqual({
      minimum: 'standard',
      preferred: 'standard',
      maximum: 'lossless',
    })
  })
})
