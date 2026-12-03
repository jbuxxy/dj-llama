// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { albumTitleKey, pickRequestedAlbum } from '@/core/acquire/request-album'
import type { CatalogAlbum } from '@/core/catalog'

const album = (over: Partial<CatalogAlbum>): CatalogAlbum => ({
  provider: 'apple',
  id: over.title ?? 'x',
  title: 'Views',
  artistName: 'Drake',
  ...over,
})

describe('albumTitleKey', () => {
  it('ignores edition words and Apple suffixes, keeps real title differences', () => {
    expect(albumTitleKey('Views (Deluxe Edition)')).toBe(albumTitleKey('Views'))
    expect(albumTitleKey('Rumours (2004 Remaster)')).toBe(albumTitleKey('Rumours'))
    expect(albumTitleKey('Skechers - Single')).toBe(albumTitleKey('Skechers'))
    expect(albumTitleKey('Views From the 6')).not.toBe(albumTitleKey('Views'))
  })
})

describe('pickRequestedAlbum', () => {
  it('prefers the plain edition with the usual track count over deluxe and compilations', () => {
    const picked = pickRequestedAlbum(
      [
        album({ id: 'deluxe', title: 'Views (Deluxe)', trackCount: 24 }),
        album({ id: 'comp', title: 'Views', isCompilation: true, trackCount: 20 }),
        album({ id: 'plain', title: 'Views', trackCount: 20 }),
        album({ id: 'other', title: 'Views', artistName: 'Someone Else', trackCount: 20 }),
      ],
      { artistName: 'Drake', title: 'Views', trackCount: 20 },
    )
    expect(picked?.id).toBe('plain')
  })

  it('returns null rather than a different album', () => {
    expect(
      pickRequestedAlbum([album({ title: 'More Life' })], { artistName: 'Drake', title: 'Views' }),
    ).toBeNull()
  })
})
