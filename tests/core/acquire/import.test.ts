// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cleanName,
  libraryRelativePath,
  sameNameSong,
  tagArgs,
  verifyDownloaded,
} from '@/core/acquire/import'
import type { QualityRange } from '@/core/acquire/quality'

describe('cleanName (the library naming rules)', () => {
  it('uses smart colon replacement and the bad-character table', () => {
    expect(cleanName('Spider-Man: Into the Spider-Verse')).toBe(
      'Spider-Man - Into the Spider-Verse',
    )
    expect(cleanName('Who? What*')).toBe('Who! What-')
    expect(cleanName('AC/DC')).toBe('AC+DC')
    expect(cleanName('"Quoted" <x>|')).toBe('Quoted x')
    expect(cleanName('Mr.')).toBe('Mr')
  })
})

describe('libraryRelativePath', () => {
  it('matches the existing library layout', () => {
    expect(
      libraryRelativePath(
        {
          artistName: 'Offset',
          albumTitle: 'KIARI',
          title: 'Different Species',
          trackNumber: 5,
          year: '2025-08-22',
        },
        'mp3',
      ),
    ).toBe('Offset/(2025) KIARI/Offset_KIARI_05_Different Species.mp3')
  })

  it('uses disc-track numbering on multi-disc albums', () => {
    expect(
      libraryRelativePath(
        {
          artistName: 'Michael Jackson',
          albumTitle: 'HIStory - Past, Present and Future, Book I',
          title: 'Man in the Mirror',
          trackNumber: 8,
          discNumber: 1,
          discCount: 2,
          year: '1995',
        },
        'flac',
      ),
    ).toBe(
      'Michael Jackson/(1995) HIStory - Past, Present and Future, Book I/Michael Jackson_HIStory - Past, Present and Future, Book I_01-08_Man in the Mirror.flac',
    )
  })
})

describe('verifyDownloaded', () => {
  const range: QualityRange = { minimum: 'standard', preferred: 'standard', maximum: 'lossless' }

  it('accepts the right length and an in-range tier', () => {
    const r = verifyDownloaded(
      { codec: 'mp3', bitrateKbps: 128, durationMs: 184_346, tags: {} },
      { range, expectedDurationMs: 184_000 },
    )
    expect(r).toEqual({ ok: true, tier: 'standard' })
  })

  it('rejects a wrong length, a too-low bitrate and an out-of-range tier', () => {
    expect(
      verifyDownloaded(
        { codec: 'mp3', bitrateKbps: 128, durationMs: 240_000, tags: {} },
        { range, expectedDurationMs: 184_000 },
      ).ok,
    ).toBe(false)
    expect(
      verifyDownloaded({ codec: 'mp3', bitrateKbps: 64, durationMs: 184_000, tags: {} }, { range })
        .ok,
    ).toBe(false)
    expect(
      verifyDownloaded({ codec: 'flac', bitDepth: 24, durationMs: 184_000, tags: {} }, { range })
        .ok,
    ).toBe(false)
  })
})

describe('tagArgs', () => {
  it('writes only known fields', () => {
    expect(tagArgs({ artistName: 'A', albumTitle: 'B', title: 'C', isrc: 'X1' })).toEqual([
      '-metadata',
      'artist=A',
      '-metadata',
      'album_artist=A',
      '-metadata',
      'album=B',
      '-metadata',
      'title=C',
      '-metadata',
      'ISRC=X1',
    ])
  })
})

describe('verifyDownloaded length margin', () => {
  const range: QualityRange = { minimum: 'standard', preferred: 'standard', maximum: 'lossless' }
  it('allows master-to-master drift on longer tracks', () => {
    expect(
      verifyDownloaded(
        { codec: 'mp3', bitrateKbps: 320, durationMs: 234_000, tags: {} },
        { range, expectedDurationMs: 229_307 },
      ).ok,
    ).toBe(true)
  })
  it('allows more drift when the file is the same recording by ISRC', () => {
    const file = { codec: 'mp3', bitrateKbps: 128, durationMs: 271_000, tags: {} }
    // Terry Dexter: 264 s on Apple, 271 s on Deezer under the same ISRC.
    expect(verifyDownloaded(file, { range, expectedDurationMs: 264_000 }).ok).toBe(false)
    expect(
      verifyDownloaded(file, { range, expectedDurationMs: 264_000, sameRecording: true }).ok,
    ).toBe(true)
    // Not a radio edit vs album version, though.
    expect(
      verifyDownloaded(
        { ...file, durationMs: 210_000 },
        { range, expectedDurationMs: 264_000, sameRecording: true },
      ).ok,
    ).toBe(false)
  })
  it('accepts short intros and outros that vary between editions', () => {
    const mp3 = (durationMs: number) => ({ codec: 'mp3', bitrateKbps: 320, durationMs, tags: {} })
    expect(verifyDownloaded(mp3(26_000), { range, expectedDurationMs: 20_000 }).ok).toBe(true)
    expect(verifyDownloaded(mp3(14_000), { range, expectedDurationMs: 15_000 }).ok).toBe(true)
    expect(verifyDownloaded(mp3(40_000), { range, expectedDurationMs: 20_000 }).ok).toBe(false)
    expect(verifyDownloaded(mp3(14_000), { range }).ok).toBe(false)
  })
  it('still rejects an edit that is clearly different', () => {
    expect(
      verifyDownloaded(
        { codec: 'mp3', bitrateKbps: 320, durationMs: 215_000, tags: {} },
        { range, expectedDurationMs: 229_307 },
      ).ok,
    ).toBe(false)
  })
})

it('finds a song already there under another extension', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'twin-'))
  for (const f of ['01 Song.m4a', '02 Other.jpg', '03 Own.mp3']) await writeFile(join(dir, f), 'x')
  expect(await sameNameSong(join(dir, '01 Song.mp3'))).toBe(join(dir, '01 Song.m4a'))
  expect(await sameNameSong(join(dir, '02 Other.mp3'))).toBeNull()
  expect(await sameNameSong(join(dir, '03 Own.mp3'))).toBeNull()
  expect(await sameNameSong(join(dir, 'missing/01.mp3'))).toBeNull()
  await rm(dir, { recursive: true })
})
