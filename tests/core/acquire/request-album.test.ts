// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  albumTitleKey,
  pickRequestedAlbum,
  resolveRequestedAlbum,
} from '@/core/acquire/request-album'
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

describe('resolveRequestedAlbum', () => {
  const mb = (over = {}) => ({
    getReleaseGroupDetail: vi.fn(async () => ({
      id: 'rg',
      title: 'Views',
      secondaryTypes: [],
      firstReleaseDate: '2016-04-29',
      releases: [{ id: 'r1', title: 'Views', barcode: '111', date: '2016-04-29', trackCount: 20 }],
    })),
    getReleaseTracks: vi.fn(async () => [
      { title: 'Keep the Family Close', position: '1', length: 328_000 },
    ]),
    ...over,
  })

  it('finds the exact edition by barcode first', async () => {
    const catalog = {
      albumsByUpc: vi.fn(async () => [album({ id: 'by-upc', upc: '111', trackCount: 20 })]),
      searchAlbum: vi.fn(async () => []),
      albumTracks: vi.fn(async () => [
        {
          provider: 'apple',
          id: 't',
          title: 'Keep the Family Close',
          artistName: 'Drake',
          isrc: 'X',
        },
      ]),
    }
    const res = await resolveRequestedAlbum(
      { catalog: catalog as never, mb: mb() },
      { artistName: 'Drake', releaseGroupMbid: 'rg', artistMbid: 'a' },
    )
    expect(res?.album.id).toBe('by-upc')
    expect(catalog.albumsByUpc).toHaveBeenCalledWith(['111'])
    expect(catalog.searchAlbum).not.toHaveBeenCalled()
    expect(res?.musicbrainz).toEqual({ releaseGroupId: 'rg', artistId: 'a' })
  })

  it("falls back to MusicBrainz's tracklist when no catalog lists the album", async () => {
    const catalog = {
      albumsByUpc: vi.fn(async () => []),
      searchAlbum: vi.fn(async () => []),
      albumTracks: vi.fn(async () => []),
    }
    const res = await resolveRequestedAlbum(
      { catalog: catalog as never, mb: mb() },
      { artistName: 'Drake', releaseGroupMbid: 'rg' },
    )
    expect(res?.album.provider).toBe('musicbrainz')
    expect(res?.tracks).toEqual([
      { title: 'Keep the Family Close', trackNumber: 1, durationMs: 328_000 },
    ])
  })
})
