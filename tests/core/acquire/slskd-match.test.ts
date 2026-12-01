// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  albumCandidates,
  fileTier,
  remoteParts,
  titleFromFilename,
  trackCandidates,
} from '@/core/acquire/sources/slskd'

const peer = (username: string, files: Array<Record<string, unknown>>, free = true) => ({
  username,
  hasFreeUploadSlot: free,
  uploadSpeed: 1_000_000,
  queueLength: 0,
  files: files as never,
})
const file = (path: string, extra: Record<string, unknown> = {}) => ({
  filename: path,
  size: 1,
  ...extra,
})

describe('filename parsing', () => {
  it('splits backslash paths and strips track numbers / artist prefixes', () => {
    expect(remoteParts('@@abc\\Music\\GNR\\Appetite\\09 - Song.flac')).toEqual({
      dir: 'Appetite',
      base: '09 - Song.flac',
    })
    expect(titleFromFilename('09 - Sweet Child O Mine.flac', "Guns N' Roses")).toBe(
      'Sweet Child O Mine',
    )
    expect(titleFromFilename('Kool & The Gang - Celebration.mp3', 'Kool & The Gang')).toBe(
      'Celebration',
    )
    expect(titleFromFilename('466. Kool & The Gang - Celebration.flac', 'Kool & The Gang')).toBe(
      'Celebration',
    )
  })

  it('reads quality from the file, not the name', () => {
    expect(fileTier(file('a.mp3', { bitRate: 320 }) as never)).toBe('high')
    expect(fileTier(file('a.flac', { bitDepth: 24 }) as never)).toBe('hires')
    expect(fileTier(file('cover.jpg') as never)).toBeNull()
  })
})

describe('trackCandidates', () => {
  it('keeps only the right song within 3 s, best quality first', () => {
    const c = trackCandidates(
      [
        peer('a', [
          file('x\\Celebration.mp3', { bitRate: 128, length: 298 }),
          file('x\\Celebration (Live).flac', { length: 400 }),
          file('x\\Celebration.flac', { length: 330 }), // wrong length
        ]),
        peer('b', [file('y\\01 - Celebration.flac', { bitDepth: 16, length: 297 })]),
      ],
      { kind: 'track', artistName: 'Kool & The Gang', title: 'Celebration', durationMs: 298_000 },
    )
    expect(c.map((x) => [x.tier, x.ref.username])).toEqual([
      ['lossless', 'b'],
      ['standard', 'a'],
    ])
  })
})

describe('albumCandidates', () => {
  const tracks = ['One', 'Two', 'Three', 'Four', 'Five'].map((title) => ({ title }))
  const folder = (dir: string, names: string[]) =>
    names.map((n, i) => file(`m\\${dir}\\${String(i + 1).padStart(2, '0')} - ${n}.flac`))

  it('needs the wanted song and most of the tracklist', () => {
    const c = albumCandidates(
      [
        peer('full', folder('Album', ['One', 'Two', 'Three', 'Four', 'Five'])),
        peer('partial', folder('Album', ['One', 'Two'])),
        peer('nowanted', folder('Album', ['One', 'Two', 'Four', 'Five', 'Six'])),
      ],
      { kind: 'album', artistName: 'X', title: 'Album', wantedTrackTitle: 'Three', tracks },
    )
    expect(c.map((x) => x.ref.username)).toEqual(['full'])
  })

  it('skips box sets much larger than the album', () => {
    const big = folder('Box', [
      ...Array.from({ length: 30 }, (_, i) => `Bonus ${i}`),
      'One',
      'Two',
      'Three',
      'Four',
      'Five',
    ])
    const c = albumCandidates([peer('box', big)], {
      kind: 'album',
      artistName: 'X',
      title: 'Album',
      wantedTrackTitle: 'Three',
      tracks,
    })
    expect(c).toHaveLength(0)
  })
})

describe('candidate diversity', () => {
  it('keeps lower tiers even when many FLACs exist (so a High preference can win)', () => {
    const flacs = Array.from({ length: 12 }, (_, i) =>
      file(`d${i}\\Celebration.flac`, { bitDepth: 16 }),
    )
    const c = trackCandidates(
      [peer('many', flacs), peer('mp3', [file('m\\Celebration.mp3', { bitRate: 320 })])],
      { kind: 'track', artistName: 'Kool & The Gang', title: 'Celebration' },
    )
    expect(c.filter((x) => x.tier === 'lossless')).toHaveLength(3)
    expect(c.some((x) => x.tier === 'high')).toBe(true)
  })
})
