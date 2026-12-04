// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { folderMatchesAlbum } from '@/core/acquire/sources/slskd'
import {
  albumTitleKey,
  releaseTitleVariants,
  sameAlbum,
  splitBundle,
  titleVariants,
} from '@/core/catalog/album-title'

describe('splitBundle', () => {
  it('splits combined releases into their albums', () => {
    expect(splitBundle('2 for 1: Tuesday Night Music Club + Sheryl Crow')).toEqual([
      'Tuesday Night Music Club',
      'Sheryl Crow',
    ])
    expect(splitBundle('Hot Fuss / Sam’s Town / Sawdust')).toEqual([
      'Hot Fuss',
      'Sam’s Town',
      'Sawdust',
    ])
    expect(splitBundle('2 for 1: A / B')).toEqual(['A', 'B'])
  })

  it('leaves single albums alone', () => {
    expect(splitBundle('Parklife')).toBeNull()
    expect(splitBundle('Tom + Jerry')).toBeNull() // "+" only after "2 for 1:"
    expect(splitBundle('AC/DC Live')).toBeNull()
  })
})

describe('titleVariants', () => {
  it('adds the parts either side of a colon that name a record on their own', () => {
    expect(titleVariants('Eels With Strings: Live at Town Hall')).toEqual([
      'Eels With Strings: Live at Town Hall',
      'Live at Town Hall',
      'Eels With Strings',
    ])
    // A bare date isn't a title.
    expect(titleVariants('1994-04-03: Fox Theater, Atlanta, GA, USA')).toEqual([
      '1994-04-03: Fox Theater, Atlanta, GA, USA',
      'Fox Theater, Atlanta, GA, USA',
    ])
    expect(titleVariants('Parklife')).toEqual(['Parklife'])
  })
})

describe('folderMatchesAlbum (albums no catalog lists)', () => {
  const title = '1994-04-03: Fox Theater, Atlanta, GA, USA'
  it('wants the artist, most of the title and the exact date', () => {
    expect(
      folderMatchesAlbum(
        '@@u\\Music\\Pearl Jam\\1994-04-03 Fox Theater Atlanta GA\\',
        'Pearl Jam',
        title,
      ),
    ).toBe(true)
    expect(
      folderMatchesAlbum(
        '@@u\\Pearl Jam\\Pearl Jam 1994.04.03 - Fox Theater, Atlanta\\',
        'Pearl Jam',
        title,
      ),
    ).toBe(true)
    // Another night at the same venue.
    expect(
      folderMatchesAlbum('@@u\\Pearl Jam\\1994-04-08 Fox Theater Atlanta GA\\', 'Pearl Jam', title),
    ).toBe(false)
    // Another artist's folder.
    expect(
      folderMatchesAlbum('@@u\\Vedder\\1994-04-03 Fox Theater Atlanta GA\\', 'Pearl Jam', title),
    ).toBe(false)
  })

  it('accepts the main title on its own', () => {
    expect(
      folderMatchesAlbum(
        '@@u\\Bloc Party\\Always New Depths (B-Sides)\\',
        'Bloc Party',
        'Always New Depths: The Complete Silent Alarm B-Sides & Remixes',
      ),
    ).toBe(true)
  })
})

describe('albumTitleKey', () => {
  it('drops punctuation, editions and label prefixes', () => {
    expect(albumTitleKey("Everybody Else Is Doing It, So Why Can't We? (Remastered 2026)")).toBe(
      albumTitleKey('Everybody Else Is Doing It So Why Can’t We'),
    )
    expect(albumTitleKey('Disturbing Tha Peace Presents Bobby Valentino')).toBe('bobby valentino')
    expect(albumTitleKey('÷')).toBe('÷')
    expect(albumTitleKey('Parklife (Remixes)')).not.toBe(albumTitleKey('Parklife'))
  })
})

describe('titleVariants with the artist', () => {
  it('adds the title without the artist name when the rest stands alone', () => {
    expect(titleVariants('The Very Best of UB40: 1980–2000', 'UB40')).toContain('The Very Best of')
    expect(titleVariants('Bobby Valentino', 'Bobby V.')).toEqual(['Bobby Valentino'])
    expect(titleVariants('VOID', 'VOID')).toEqual(['VOID'])
  })
})

describe('sameAlbum', () => {
  it('matches the album whatever the punctuation or edition', () => {
    expect(
      sameAlbum(
        'Furious 7 (Original Motion Picture Soundtrack)',
        'Furious 7: Original Motion Picture Soundtrack',
      ),
    ).toBe(true)
    expect(
      sameAlbum('Walt Disney World Official Album (Deluxe)', 'Walt Disney World Official Album'),
    ).toBe(true)
    expect(sameAlbum('Walt Disney World Band', 'Walt Disney World Official Album')).toBe(false)
    expect(sameAlbum(null, 'X')).toBe(false)
  })
})

describe('language editions and release names', () => {
  it('keeps a language edition apart from the original', () => {
    expect(
      albumTitleKey(
        'The Little Mermaid (Mandarin Chinese Original Motion Picture Soundtrack/Deluxe Edition)',
      ),
    ).not.toBe(albumTitleKey('The Little Mermaid'))
    expect(albumTitleKey('Coco (Spanish Version)')).not.toBe(albumTitleKey('Coco'))
  })
  it('offers a release its main title, never the part after the colon', () => {
    expect(releaseTitleVariants('Gimme Some Truth: The Ultimate Mixes (Deluxe Edition)')).toEqual([
      'Gimme Some Truth: The Ultimate Mixes (Deluxe Edition)',
      'Gimme Some Truth',
    ])
    expect(releaseTitleVariants('Finding Nemo: The Musical')).not.toContain('The Musical')
  })
})
