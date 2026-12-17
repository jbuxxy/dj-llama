// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  artistCreditMatches,
  foldAccents,
  searchQueries,
  searchTitle,
  titleMatches,
} from '@/core/catalog/match'

describe('titleMatches', () => {
  it('matches an apostrophe that became a space', () => {
    expect(
      titleMatches(
        "I Think I'll Just Stay Here And Drink",
        'I Think I ll Just Stay Here And Drink',
      ),
    ).toBe(true)
    expect(titleMatches('Some Body', 'Nobody')).toBe(false)
  })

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

import { matchingRecordings } from '@/core/catalog/match'

describe('matchingRecordings edge cases', () => {
  const t = (title: string, artistName: string, durationMs?: number) =>
    ({ provider: 'apple', id: title + artistName, title, artistName, durationMs }) as never

  it('allows master-to-master length drift', () => {
    expect(
      matchingRecordings([t('Gun', 'Doja Cat', 177_000)], {
        artistName: 'Doja Cat',
        title: 'Gun',
        durationMs: 181_000,
      }),
    ).toHaveLength(1)
  })

  it('treats hyphens and spaces alike', () => {
    expect(titleMatches('Aku Aku', 'Aku‐Aku')).toBe(true)
  })

  it('accepts a renamed artist only when the length agrees', () => {
    const r = [t('Bubblegum Bitch', 'Marina and The Diamonds', 155_000)]
    expect(
      matchingRecordings(r, {
        artistName: 'MARINA',
        title: 'Bubblegum Bitch',
        durationMs: 154_000,
      }),
    ).toHaveLength(1)
    expect(matchingRecordings(r, { artistName: 'MARINA', title: 'Bubblegum Bitch' })).toHaveLength(
      0,
    )
    expect(
      matchingRecordings(r, {
        artistName: 'MARINA',
        title: 'Bubblegum Bitch',
        durationMs: 200_000,
      }),
    ).toHaveLength(0)
  })
})

describe('version spellings', () => {
  it('matches " - Remix" with "(Remix)" but never the plain song', () => {
    expect(titleMatches('Do You Mind (Remix)', 'Do You Mind - Remix')).toBe(true)
    expect(titleMatches('Slow Down (12" Version)', 'Slow Down - 12" Version')).toBe(true)
    expect(titleMatches('Do You Mind', 'Do You Mind - Remix')).toBe(false)
  })

  it('keeps a requested karaoke/live version instead of filtering it out', () => {
    const r = [
      {
        provider: 'apple',
        id: 'k',
        title: 'Supalonely (Karaoke Version)',
        artistName: 'Party Tyme',
        album: { provider: 'apple', id: 'a', title: 'Karaoke Hits', artistName: 'Party Tyme' },
      },
    ] as never
    expect(
      matchingRecordings(r, { artistName: 'Party Tyme', title: 'Supalonely - Karaoke Version' }),
    ).toHaveLength(1)
    expect(matchingRecordings(r, { artistName: 'Party Tyme', title: 'Supalonely' })).toHaveLength(0)
  })
})

describe('album titles are only a hint', () => {
  const rec = (title: string, album: string, id = album) =>
    ({ id, title, artistName: 'Drake', album: { id, title: album }, durationMs: 149_000 }) as never

  it('still finds a studio song on an album whose name says "Demo"', () => {
    const found = matchingRecordings(
      [rec('Pain 1993 (feat. Playboi Carti)', 'Dark Lane Demo Tapes')],
      { artistName: 'Drake', title: 'Pain 1993 (with Playboi Carti)' },
    )
    expect(found).toHaveLength(1)
  })

  it('prefers the plain album when a live album also matches', () => {
    const found = matchingRecordings(
      [rec('Hold On', 'Live at the O2'), rec('Hold On', 'Nothing Was the Same')],
      { artistName: 'Drake', title: 'Hold On' },
    )
    expect(found.map((r) => r.album?.title)).toEqual(['Nothing Was the Same'])
  })
})

describe('titleMatches: where the song is from', () => {
  it('ignores a quoted or soundtrack "From ..." tag', () => {
    expect(titleMatches('Hot Potato (From "Toy Story Midway Mania!")', 'Hot Potato')).toBe(true)
    expect(
      titleMatches(
        'The Tiki, Tiki, Tiki Room (From "The Enchanted Tiki Room")',
        'The Tiki, Tiki, Tiki Room',
      ),
    ).toBe(true)
    expect(
      titleMatches('Kiss the Girl (From The Little Mermaid Soundtrack)', 'Kiss the Girl'),
    ).toBe(true)
    expect(titleMatches('Song - From "A Movie"', 'Song')).toBe(true)
  })
  it('keeps a "From" that is part of the title', () => {
    expect(titleMatches('Love (From a Distance)', 'Love')).toBe(false)
  })
})

describe('searchTitle', () => {
  it('searches without tags a file or catalog entry rarely carries', () => {
    expect(searchTitle('Hot Potato (From "Toy Story Midway Mania!")')).toBe('Hot Potato')
    expect(searchTitle('No Love (From The Rush Hour Soundtrack)')).toBe('No Love')
    expect(
      searchTitle('Much Too Young (To Feel This Damn Old) - Recorded at Spotify Studios NYC'),
    ).toBe('Much Too Young (To Feel This Damn Old)')
    expect(searchTitle('Six Days (feat. Mos Def) (Remix)')).toBe('Six Days (Remix)')
    expect(searchTitle('Celebration (Single Version)')).toBe('Celebration')
  })
  it('folds accents', () => {
    expect(foldAccents('JAŸ-Z')).toBe('JAY-Z')
  })
})
