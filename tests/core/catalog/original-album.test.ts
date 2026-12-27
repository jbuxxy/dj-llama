// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  albumTier,
  isVariousArtistsSoundtrack,
  pickOriginalAlbum,
} from '@/core/catalog/original-album'
import type { CatalogAlbum, CatalogTrack } from '@/core/catalog/types'

// Fixtures mirror real Apple Music answers captured 2026-12-01.
let n = 0
const v = (title: string, album: Partial<CatalogAlbum> & { title: string }): CatalogTrack => ({
  provider: 'apple',
  id: `t${++n}`,
  title,
  artistName: 'X',
  album: { provider: 'apple', id: `a${n}`, artistName: 'X', ...album },
})

describe('pickOriginalAlbum', () => {
  it('Appetite: original edition over Super Deluxe and comps on the same date', () => {
    const pick = pickOriginalAlbum([
      v("Sweet Child O' Mine", {
        title: 'Greatest Hits',
        releaseDate: '2004-03-23',
        isCompilation: true,
      }),
      v("Sweet Child O' Mine", {
        title: 'GNR: The Epics',
        releaseDate: '2025-11-28',
        trackCount: 8,
      }),
      v("Sweet Child O' Mine", {
        title: 'Appetite For Destruction (Super Deluxe)',
        releaseDate: '1987-07-21',
        trackCount: 51,
      }),
      v("Sweet Child O' Mine", {
        title: 'Appetite For Destruction',
        releaseDate: '1987-07-21',
        trackCount: 12,
      }),
    ])
    expect(pick?.title).toBe('Appetite For Destruction')
  })

  it('Walking On Sunshine: the 1985 album beats dozens of later compilations', () => {
    const pick = pickOriginalAlbum([
      v('Walking On Sunshine', {
        title: 'Songs of Summer',
        releaseDate: '2013-01-01',
        isCompilation: true,
      }),
      v('Walking On Sunshine', {
        title: 'Oktoberfest 2022',
        releaseDate: '2022-07-26',
        isCompilation: true,
      }),
      v('Walking On Sunshine', { title: 'Katrina and the Waves', releaseDate: '1985-03-22' }),
    ])
    expect(pick?.title).toBe('Katrina and the Waves')
  })

  it('soundtrack-only songs still resolve (soundtracks are flagged as compilations)', () => {
    const pick = pickOriginalAlbum([
      v('AHH YEA', {
        title: 'Grand Theft Auto VI: The Album (Deluxe Edition)',
        releaseDate: '2026-11-23',
        isCompilation: true,
        trackCount: 57,
      }),
      v('AHH YEA', {
        title: 'Grand Theft Auto VI: The Album',
        releaseDate: '2026-11-20',
        isCompilation: true,
        trackCount: 34,
      }),
    ])
    expect(pick?.title).toBe('Grand Theft Auto VI: The Album')
  })

  it('an album beats an earlier single, and DJ mixes / live albums are never picked', () => {
    const pick = pickOriginalAlbum([
      v('Different Species', { title: 'Different Species - Single', releaseDate: '2025-07-01' }),
      v('Different Species (Mixed)', {
        title: 'Late Night Drive (DJ Mix)',
        releaseDate: '2024-01-09',
      }),
      v('Different Species', { title: 'KIARI', releaseDate: '2025-08-22' }),
    ])
    expect(pick?.title).toBe('KIARI')
  })

  it('a soundtrack beats the single, named by the song or by its own title', () => {
    const single = {
      title: 'The Raven I (From The Hunger Games: Sunrise on the Reaping) - Single',
      releaseDate: '2026-10-01',
      isSingle: true,
    }
    const film = {
      title: 'The Hunger Games: Sunrise on the Reaping - The Album',
      releaseDate: '2026-11-13',
      isCompilation: true,
    }
    const hits = { title: 'Film Hits 2026', releaseDate: '2026-10-02', isCompilation: true }
    const named = pickOriginalAlbum([
      v('The Raven I (From The Hunger Games: Sunrise on the Reaping)', single),
      v('The Raven I', film),
      v('The Raven I', hits),
    ])
    expect(named?.title).toBe(film.title)
    expect(named && albumTier(named)).toBe(0)
    const ost = { title: 'Top Gun (Original Motion Picture Soundtrack)', isCompilation: true }
    expect(pickOriginalAlbum([v('Song', { title: 'Song - Single' }), v('Song', ost)])?.title).toBe(
      ost.title,
    )
    expect(
      pickOriginalAlbum([v('Song', ost), v('Song', { title: 'Debut', releaseDate: '1999' })])
        ?.title,
    ).toBe('Debut')
    expect(pickOriginalAlbum([v('Song', { title: 'Song - Single' }), v('Song', hits)])?.title).toBe(
      'Song - Single',
    )
  })

  it('falls back to the single when that is all there is', () => {
    const pick = pickOriginalAlbum([
      v('BBA Spice', { title: 'Bba Spice - Single', releaseDate: '2026-07-29' }),
    ])
    expect(pick?.title).toBe('Bba Spice - Single')
  })
})

describe('artist greatest-hits', () => {
  it("is treated as a compilation even when the provider doesn't flag it", () => {
    const pick = pickOriginalAlbum([
      v('Celebration', {
        title: "Everything's Kool & The Gang (Greatest Hits & More)",
        releaseDate: '1988-07-25',
      }),
      v('Celebration (Single Version)', { title: 'Celebrate!', releaseDate: '1980-09-29' }),
    ])
    expect(pick?.title).toBe('Celebrate!')
  })
})

describe('isVariousArtistsSoundtrack', () => {
  const by = (...names: string[]) => names.map((artistName) => ({ artistName }))
  const film = (title: string) => ({ provider: 'apple' as const, id: '1', title, artistName: 'X' })
  const four = by('A & Z', 'B', 'C', 'D')
  it('needs a soundtrack with four or more lead artists, none on most of it', () => {
    const is = (title: string, tracks = four) => isVariousArtistsSoundtrack(film(title), tracks)
    expect(is('The Film (Music From & Inspired By)')).toBe(true)
    expect(is('Greatest Hits')).toBe(false)
    expect(is('The Film (Original Motion Picture Soundtrack)', by('A', 'B', 'C'))).toBe(false)
    expect(is('The Film (Soundtrack)', by('A', 'A', 'A', 'A', 'B', 'C', 'D'))).toBe(false)
    expect(is('The Show (Original Broadway Cast Recording)')).toBe(false)
  })

  it("leaves a cast's album under the cast's name", () => {
    const by4 = (artistName: string) =>
      isVariousArtistsSoundtrack({ ...film('The Film (Soundtrack)'), artistName }, four)
    expect(by4('KPop Demon Hunters Cast')).toBe(false)
    expect(by4('Descendants – Cast')).toBe(false)
    expect(by4('Cast of The Film')).toBe(false)
    expect(by4('Castaways')).toBe(true)
  })
})
