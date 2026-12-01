// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { songMatches } from '@/core/acquire/sources/youtube'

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
