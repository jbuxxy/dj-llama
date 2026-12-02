// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isNewMusic } from '@/core/acquire/new-releases'

const a = (title: string, over = {}) => ({ title, ...over })

describe("a followed artist's new releases", () => {
  it('takes new albums and EPs', () => {
    expect(isNewMusic(a('Pollinator'))).toBe(true)
    expect(isNewMusic(a('Maria - EP'))).toBe(true)
  })
  it('skips singles, live records, remix collections and compilations (Blondie, 2026-12-01)', () => {
    expect(isNewMusic(a('Rapture (Live from Havana, 2019) - Single'))).toBe(false)
    expect(isNewMusic(a('Vivir en la Habana (Live from Havana, 2019)'))).toBe(false)
    expect(isNewMusic(a('Long Time (Remixes) - Single'))).toBe(false)
    expect(isNewMusic(a('Fun (Remixes) - EP'))).toBe(false)
    expect(isNewMusic(a('Greatest Hits', { isCompilation: true }))).toBe(false)
    expect(isNewMusic(a('Atomic', { isSingle: true }))).toBe(false)
  })
})
