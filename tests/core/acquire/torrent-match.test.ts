import { describe, expect, it } from 'vitest'
import { infoHashOf, torrentCandidates } from '@/core/acquire/sources/torrent'
import type { Wanted } from '@/core/acquire/types'

const wanted: Wanted = {
  kind: 'album',
  artistName: 'Oasis',
  title: 'Definitely Maybe',
  year: '1994',
}

describe('torrent releases', () => {
  it('keeps torrent releases of this album and skips usenet', () => {
    const hash = 'a'.repeat(40)
    const found = torrentCandidates(
      [
        {
          guid: '1',
          title: 'Oasis-Definitely Maybe-1994-FLAC',
          protocol: 'torrent',
          indexer: '1337x',
          magnetUrl: `magnet:?xt=urn:btih:${hash}`,
          size: 400_000_000,
        },
        {
          guid: '2',
          title: 'Oasis-Definitely Maybe-1994-FLAC',
          protocol: 'usenet',
          downloadUrl: 'http://sab/nzb',
          size: 400_000_000,
        },
        {
          guid: '3',
          title: 'Blur-Parklife-FLAC',
          protocol: 'torrent',
          magnetUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          size: 400_000_000,
        },
      ],
      wanted,
    )
    expect(found).toHaveLength(1)
    expect(found[0]?.source).toBe('torrent')
    expect(found[0]?.tier).toBe('lossless')
    expect(found[0]?.ref.infoHash).toBe(hash)
  })

  it('reads a 40-character info hash and ignores base32', () => {
    expect(infoHashOf({ infoHash: 'ABCD'.repeat(10) })).toBe('abcd'.repeat(10))
    expect(infoHashOf({ infoHash: 'MFRGG'.repeat(6) })).toBeNull()
    expect(infoHashOf({ magnetUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' })).toBe(
      '0123456789abcdef0123456789abcdef01234567',
    )
  })
})
