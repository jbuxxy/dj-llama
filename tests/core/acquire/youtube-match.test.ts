// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { songMatches, songOnAlbum } from '@/core/acquire/sources/youtube'

const song = (over: Record<string, unknown> = {}) => ({
  videoId: 'v',
  title: 'Cypher A -RAPSTAR 2026-',
  artists: ['BabyNyca', 'jellyy', 'Joe Cupertino', 'Nust B'],
  durationSeconds: 375,
  ...over,
})

describe('songMatches', () => {
  const wanted = { artistName: 'BabyNyca', title: 'Cypher A -RAPSTAR 2026-', durationMs: 375_000 }

  it('accepts the song with a collaboration credit', () => {
    expect(songMatches(song(), wanted)).toBe(true)
  })

  it('rejects other songs, other artists and wrong lengths', () => {
    expect(songMatches(song({ title: 'Cypher H -RAPSTAR 2026-' }), wanted)).toBe(false)
    expect(songMatches(song({ artists: ['Buz'] }), wanted)).toBe(false)
    expect(songMatches(song({ durationSeconds: 361 }), wanted)).toBe(false)
  })
})

describe('songOnAlbum: a song credited to someone else on the wanted album', () => {
  const wanted = {
    title: 'Hot Potato (From "Toy Story Midway Mania!")',
    albumTitle: 'Walt Disney World Official Album',
    durationMs: 95_000,
  }
  const song = (over: Record<string, unknown> = {}) => ({
    videoId: 'abcdefghijk',
    title: 'Hot Potato (From "Toy Story Midway Mania!")',
    artists: ['Don Rickles'],
    albumTitle: 'Walt Disney World Official Album',
    durationSeconds: 96,
    ...over,
  })
  it('takes the same title on the same album at the same length', () => {
    expect(songOnAlbum(song(), wanted)).toBe(true)
  })
  it('needs the album, the length, and a known length to compare', () => {
    expect(songOnAlbum(song({ albumTitle: 'Toy Story Favorites' }), wanted)).toBe(false)
    expect(songOnAlbum(song({ durationSeconds: 120 }), wanted)).toBe(false)
    expect(songOnAlbum(song(), { ...wanted, durationMs: undefined })).toBe(false)
  })
})
