// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { pickOriginalAlbum } from '@/core/catalog/original-album'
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
