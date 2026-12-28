// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: sets just built */
import { describe, expect, it } from 'vitest'
import { removableFor, warningsFor } from '@/core/library/duplicate-rules'
import { findDuplicateSets, type LibraryTrackRow } from '@/core/library/duplicates'

let id = 0
const row = (path: string, over: Partial<LibraryTrackRow> = {}) =>
  ({
    id: ++id,
    path,
    artistName: 'Blur',
    title: 'Song 2',
    matchKey: 'blur::song 2',
    durationMs: 120_000,
    qualityTier: 'standard',
    bitrateKbps: 128,
    ...over,
  }) as LibraryTrackRow
const counts = new Map([
  ['/m/Blur/Blur', 14],
  ['/m/Blur/Best Of', 18],
  ['/m/Blur/Song 2', 1],
])

describe('findDuplicateSets', () => {
  it("puts a better sounding single's audio on the album, unless it may be another recording", () => {
    const album = row('/m/Blur/Blur/02.mp3')
    const single = row('/m/Blur/Song 2/01.flac', { qualityTier: 'lossless' })
    const [set] = findDuplicateSets([single, album], counts)
    expect(set?.masterId).toBe(album.id)
    expect(set?.removeIds).toEqual([single.id])
    expect(warningsFor(set!, album.id, [single.id])).toEqual({
      gaps: [],
      lowerQuality: false,
      swapFrom: expect.objectContaining({ id: single.id }),
    })
    expect(warningsFor({ ...set!, mayDiffer: true }, album.id, [single.id])).toMatchObject({
      lowerQuality: true,
      swapFrom: null,
    })
  })

  it('suggests removing a single, never a song off another full album', () => {
    const a = row('/m/Blur/Blur/02.mp3')
    const b = row('/m/Blur/Best Of/05.mp3', { albumTitle: 'Best Of' })
    const s = row('/m/Blur/Song 2/01.mp3')
    const [set] = findDuplicateSets([a, b, s], counts)
    expect(set?.removeIds).toEqual([s.id])
    expect(warningsFor(set!, a.id, [b.id]).gaps).toEqual(['Best Of'])
  })

  it('leaves different lengths, live takes and unknown lengths apart', () => {
    expect(
      findDuplicateSets(
        [
          row('/m/Blur/Blur/02.mp3'),
          row('/m/Blur/Song 2/01.mp3', { durationMs: 150_000 }),
          row('/m/Blur/Live/01.mp3', { title: 'Song 2 (Live at Wembley)' }),
          row('/m/Blur/X/01.mp3', { durationMs: null }),
        ],
        counts,
      ),
    ).toEqual([])
  })

  it('finds a single tagged differently through its ISRC, but not through a junk one', () => {
    const film = {
      isrc: 'USUG12608167',
      title: 'The Raven I (From The Hunger Games)',
      matchKey: 'other',
      durationMs: 45_945,
    }
    const album = {
      isrc: 'USUG12608167',
      title: 'The Raven I',
      matchKey: 'raven',
      durationMs: 45_976,
    }
    expect(
      findDuplicateSets([row('/m/a/1.m4a', film), row('/m/b/1.mp3', album)], counts),
    ).toHaveLength(1)
    const junk = { isrc: 'PMEDIA' }
    expect(
      findDuplicateSets(
        [row('/m/a/1.m4a', { ...film, ...junk }), row('/m/b/1.mp3', { ...album, ...junk })],
        counts,
      ),
    ).toEqual([])
    expect(
      findDuplicateSets(
        [row('/m/a/1.m4a', film), row('/m/b/1.mp3', { ...album, title: 'Deep In' })],
        counts,
      ),
    ).toEqual([])
  })

  it('picks nothing for removal when the ISRCs differ', () => {
    const [set] = findDuplicateSets(
      [
        row('/m/Blur/Blur/02.mp3', { isrc: 'GBAYE9600001' }),
        row('/m/Blur/Song 2/01.mp3', { isrc: 'GBAYE1200001' }),
      ],
      counts,
    )
    expect(set).toMatchObject({ mayDiffer: true, removeIds: [] })
  })

  it('never marks a song on a whole album mislabelled as a single', () => {
    const a = row('/m/Blur/Blur/02.mp3', { albumTitle: 'Blur' })
    const b = row('/m/Blur/Best Of/05.mp3', { albumTitle: 'Best Of', releaseType: 'single' })
    expect(findDuplicateSets([a, b], counts)[0]?.removeIds).toEqual([])
  })

  it('shows other albums and same-folder copies but only marks singles', () => {
    const a = row('/m/Blur/Blur/02.mp3', { trackNumber: 2, albumTitle: 'Blur' })
    const again = row('/m/Blur/Blur/02 (1).mp3', { trackNumber: 2, albumTitle: 'Blur' })
    const partial = row('/m/Blur/Soundtrack/09.mp3', { albumTitle: 'Trainspotting' })
    const single = row('/m/Blur/Song 2/01.mp3', { albumTitle: 'Song 2 (Remastered)' })
    const [set] = findDuplicateSets([single, partial, again, a], counts)
    expect(set?.copies).toHaveLength(4)
    expect(set?.copies.find((c) => c.id === set.masterId)?.folder).toBe('/m/Blur/Blur')
    expect(removableFor(set?.copies ?? [], a.id)).toEqual([single.id])
  })
})
