// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  isHolidaySeason,
  pickSeasonal,
  rankBestOf,
  signatureSongs,
  songKey,
} from '@/core/catalog/best-of'

const hits = Array.from({ length: 30 }, (_, i) => `Hit ${i + 1}`)
const filler = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`)
const album = (title: string, releaseDate: string, tracks: string[]) => ({
  album: title,
  title,
  releaseDate,
  tracks,
})
const studio = [
  album('One', '1980', [...hits.slice(0, 5), ...filler(6, 'a')]),
  album('Two', '1983', [...hits.slice(5, 10), ...filler(6, 'b')]),
  album('Three', '1986', [...hits.slice(10, 15), ...filler(6, 'c')]),
]
const rank = (albums: ReturnType<typeof album>[], top = hits) =>
  rankBestOf(top, albums, '2026-12-27').map((p) => p.album)

describe('rankBestOf', () => {
  it('finds a best-of by its songs when the title gives nothing away', () => {
    expect(rank([...studio, album('Diamonds', '1990', hits.slice(0, 14))])).toEqual(['Diamonds'])
  })

  it('never takes a studio album or its reissue for one', () => {
    const deluxe = album('One (Deluxe Edition)', '2010', [...hits.slice(0, 5), ...filler(9, 'a')])
    expect(rank([...studio, deluxe])).toEqual([])
    // Popular as it is, all its songs are new.
    expect(rank([album('Debut', '1980', hits.slice(0, 12))])).toEqual([])
  })

  it('leaves out live, seasonal, remix and soundtrack albums, and unreleased ones', () => {
    const songs = hits.slice(0, 14)
    expect(
      rank([
        album('Greatest Hits Live', '1990', songs),
        album('The Christmas Collection', '1990', songs),
        album('Hits (Remixes)', '1990', songs),
        album('Gold (Original Motion Picture Soundtrack)', '1990', songs),
        album(
          'Best of Budapest',
          '1990',
          songs.map((s) => `${s} (Live in Budapest)`),
        ),
        album('The Essential', '2027-02-01', songs),
      ]),
    ).toEqual([])
  })

  it('weighs hits against length', () => {
    const short = album('Greatest Hits', '1990', hits.slice(0, 14))
    const better = album('The Essential', '2005', [...hits.slice(0, 26), ...filler(12, 'x')])
    const box = album('The Collection', '2010', [...hits, ...filler(75, 'y')])
    expect(rank([short, better, box])[0]).toBe('The Essential')
    expect(rank([short, box])[0]).toBe('Greatest Hits')
  })

  it('keeps one edition per album, and drops ones with too few hits', () => {
    const picks = rankBestOf(
      hits,
      [
        album('Greatest Hits', '1990', hits.slice(0, 14)),
        album('Greatest Hits (Deluxe Edition)', '2000', [...hits.slice(0, 14), ...filler(40, 'z')]),
        album('Best of the B-Sides', '1995', [...hits.slice(0, 4), ...filler(10, 'q')]),
      ],
      '2026-12-27',
    )
    expect(picks).toEqual([
      { album: 'Greatest Hits', songs: 14, hits: 14, of: 20, missing: hits.slice(14, 20) },
    ])
    expect(rankBestOf([], [])).toEqual([])
  })
})

describe('signatureSongs', () => {
  it("drops Christmas songs and other people's, unless little else is left", () => {
    const own = hits.slice(0, 10).map((title) => ({ title }))
    const extra = [
      { title: 'Christmas in Dixie' },
      { title: 'A Candle', album: { title: 'Alabama Christmas' } },
      { title: 'Kill Bill (feat. Doja Cat)' },
      { title: 'Kiss Me More (feat. SZA)' },
    ]
    expect(signatureSongs([...extra, ...own], 'Doja Cat')).toEqual([extra[3], ...own])
    expect(signatureSongs(extra, 'Doja Cat')).toEqual(extra)
    // Michael Bublé in December: five of the rest are enough to go by.
    const carols = ['Ave Maria', "Baby It's Cold Outside", 'Silver Bells'].map((title) => ({
      title,
    }))
    expect(signatureSongs([...carols, ...own.slice(0, 5)], 'Michael Bublé')).toEqual([
      ...own.slice(0, 5),
    ])
  })
})

it('sees one song through its masters', () => {
  expect(songKey('Radio Ga Ga (Remastered 2011)')).toBe(songKey('Radio Ga Ga'))
  expect(songKey('Heroes - 2017 Remaster')).toBe(songKey('Heroes'))
  expect(songKey("(I Can't Get No) Satisfaction")).toContain('satisfaction')
})

describe('holiday albums', () => {
  const carols = ['Joy to the World', 'O Holy Night', 'Silent Night', 'Jingle Bells', 'Noel']
  const pick = (albums: ReturnType<typeof album>[], top: string[] = []) =>
    pickSeasonal(top, albums, '2026-12-27')?.album

  it('goes by popular holiday songs, then full albums over EPs, then the newest', () => {
    const old = album('A Christmas Album', '1990', [...carols, ...filler(6, 'x')])
    const recent = album('Holiday Songs', '2020', [...filler(11, 'y'), 'Hard Candy Christmas'])
    const ep = album('Merry Christmas', '2024', carols)
    expect(pick([ep, old, recent])).toBe('Holiday Songs')
    expect(pick([ep, old, recent], ['Hit 1', 'O Holy Night'])).toBe('A Christmas Album')
    expect(pick([ep])).toBe('Merry Christmas')
  })

  it("knows one by its songs, and isn't fooled by names, live sets or pre-orders", () => {
    expect(pick([album('Wrapped in Red', '2013', [...carols, 'Red', 'Blue'])])).toBe(
      'Wrapped in Red',
    )
    expect(
      pick([
        album('The Essential Billie Holiday', '2010', filler(20, 'z')),
        album('Christmas Live', '2010', carols),
        album('Christmas Next Year', '2027-11-01', carols),
      ]),
    ).toBeUndefined()
    const billie = album('The Essential Billie Holiday', '2010', hits.slice(0, 14))
    expect(rank([billie])).toEqual(['The Essential Billie Holiday'])
  })

  it('runs from mid-November to the end of the year', () => {
    const at = (m: number, d: number) => isHolidaySeason(new Date(2026, m - 1, d))
    expect([at(11, 14), at(11, 15), at(12, 31), at(1, 1), at(7, 1)]).toEqual([
      false,
      true,
      true,
      false,
      false,
    ])
  })
})
