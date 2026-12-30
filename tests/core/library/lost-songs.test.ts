import { describe, expect, it } from 'vitest'
import { createLostSongs } from '@/core/library/lost-songs'

describe('createLostSongs', () => {
  const lost = createLostSongs([
    { artistName: 'Ed Sheeran', albumArtist: 'Ed Sheeran', title: 'Beautiful People' },
    { artistName: 'U2', albumArtist: null, title: 'One' },
  ])
  it('recognises a missing song however the playlist spells it', () => {
    expect(lost('Ed Sheeran', 'Beautiful People (feat. Khalid)')).toBe(true)
    expect(lost('Ed Sheeran & Khalid', 'Beautiful People')).toBe(true)
  })
  it('leaves other songs alone', () => {
    expect(lost('Metallica', 'One')).toBe(false)
    expect(lost('', 'One')).toBe(false)
    expect(lost('Ed Sheeran', 'Shape of You')).toBe(false)
  })
})
