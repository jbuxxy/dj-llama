// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { artistCreditMatches, searchQueries, titleMatches } from '@/core/catalog/match'

describe('titleMatches', () => {
  it('ignores feat. credits and same-song qualifiers', () => {
    expect(titleMatches('I LIKE IT', 'I LIKE IT (feat. Loe Shimmy)')).toBe(true)
    expect(titleMatches('Celebration (Single Version)', 'Celebration')).toBe(true)
    expect(titleMatches('Start Me Up - 2009 Remaster', 'Start Me Up')).toBe(true)
  })

  it('keeps live and remix versions distinct', () => {
    expect(titleMatches('Celebration (Live)', 'Celebration')).toBe(false)
    expect(titleMatches('Celebration (Remix)', 'Celebration')).toBe(false)
  })

  it('matches censored titles both ways', () => {
    expect(titleMatches('Ni**as in Paris', 'Ni**as In Paris')).toBe(true)
    expect(titleMatches('Niggas in Paris', 'Ni**as In Paris')).toBe(true)
  })
})

describe('artistCreditMatches', () => {
  it('matches one artist inside a collaboration credit', () => {
    expect(artistCreditMatches('Offset & Gunna', 'Offset')).toBe(true)
    expect(artistCreditMatches('BabyNyca, jellyy, Joe Cupertino & Nust B', 'BabyNyca')).toBe(true)
    expect(artistCreditMatches('Gunna', 'Offset')).toBe(false)
  })
})

describe('searchQueries', () => {
  it('adds uncensored and feat.-stripped fallbacks', () => {
    expect(searchQueries('JAŸ-Z', 'Ni**as In Paris')).toEqual([
      ['JAŸ-Z', 'Ni**as In Paris'],
      ['JAY-Z', 'In Paris'],
    ])
    expect(searchQueries('Offset', 'Different Species (feat. Gunna)')).toEqual([
      ['Offset', 'Different Species (feat. Gunna)'],
      ['Offset', 'Different Species'],
    ])
  })
})
