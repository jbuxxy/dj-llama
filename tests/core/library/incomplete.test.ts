// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { findIncompleteAlbums, type LibraryAlbumSong, numberGaps } from '@/core/library/incomplete'

const song = (path: string, title: string, over: Partial<LibraryAlbumSong> = {}) => ({
  path,
  title,
  artistName: 'Blur',
  albumArtist: null,
  albumTitle: 'Parklife',
  isrc: null,
  trackNumber: null,
  discNumber: null,
  durationMs: 180_000,
  ...over,
})
const n = (trackNumber: number, discNumber?: number) =>
  song(`/m/a/${discNumber}-${trackNumber}.mp3`, 'x', { trackNumber, discNumber })
const fetched = (downloadId: number, titles: string[], title = 'Parklife') => ({
  downloadId,
  artistName: 'Blur',
  title,
  album: null,
  tracks: titles.map((t, i) => ({ title: t, trackNumber: i + 1, durationMs: 180_000 })),
})

describe('numberGaps', () => {
  it('finds skipped numbers per disc, and lets discs keep counting', () => {
    expect(numberGaps([n(1), n(3)])).toEqual([{ disc: 1, track: 2 }])
    expect(numberGaps([n(1, 1), n(2, 1), n(3, 2), n(4, 2)])).toEqual([])
    expect(numberGaps([n(1, 1), n(2, 1), n(1, 2), n(3, 2)])).toEqual([{ disc: 2, track: 2 }])
  })
  it('says nothing about lone songs or unusable numbers', () => {
    expect(numberGaps([n(7)])).toEqual([])
    expect(numberGaps([n(101), n(103)])).toEqual([])
    expect(numberGaps([n(1), song('/m/a/x.mp3', 'x')])).toEqual([])
  })
})

describe('findIncompleteAlbums', () => {
  it('names what is missing from an album it fetched, ignoring a namesake', () => {
    const out = findIncompleteAlbums(
      [
        song('/m/Blur/Parklife/01.mp3', 'Girls & Boys', { trackNumber: 1 }),
        song('/m/Other/Parklife/02.mp3', 'Tracy Jacks (Cover)', {
          albumTitle: 'Parklife (Tribute)',
        }),
      ],
      [fetched(1, ['Girls & Boys', 'End of a Century'])],
    )
    expect(out).toMatchObject([
      { key: 'd:1', have: 1, total: 2, missing: [{ track: 2, title: 'End of a Century' }] },
    ])
  })
  it('trusts the tracklist over the numbers, and lists gaps for the rest', () => {
    const songs = [
      song('/m/Blur/Parklife/1.mp3', 'A', { trackNumber: 1 }),
      song('/m/Blur/Parklife/3.mp3', 'B', { trackNumber: 3 }),
      song('/m/VA/Mix/1.mp3', 'C', { trackNumber: 1, albumTitle: 'Mix', artistName: 'X' }),
      song('/m/VA/Mix/3.mp3', 'D', { trackNumber: 3, albumTitle: 'Mix', artistName: 'Y' }),
    ]
    expect(findIncompleteAlbums(songs, [fetched(1, ['A', 'B'])])).toEqual([
      expect.objectContaining({ key: 'f:/m/VA/Mix', artistName: 'Various Artists', total: null }),
    ])
  })
  it('leaves out albums with nothing in the library', () => {
    expect(findIncompleteAlbums([], [fetched(1, ['A', 'B'])])).toEqual([])
  })
})
