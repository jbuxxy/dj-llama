// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { type AlbumCatalog, albumsFromCatalog } from '@/core/pipeline/resolve'
import type { ResolvedArtist } from '@/core/types'

function pick(over: Partial<ResolvedArtist>): ResolvedArtist {
  return {
    mbid: 'm1',
    name: 'Artist',
    tags: [],
    genres: [],
    streamingUrls: {},
    discoveries: [],
    kind: 'album',
    releaseGroupMbid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
    suggestedAlbum: { releaseGroupId: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', title: 'Record' },
    ...over,
  }
}

function catalog(hit: Awaited<ReturnType<AlbumCatalog['findAlbum']>>): AlbumCatalog {
  return { findAlbum: vi.fn(async () => hit), newestStudioAlbum: vi.fn(async () => null) }
}

describe('albumsFromCatalog', () => {
  it('swaps a MusicBrainz pick for the same album in Apple Music, with its cover', async () => {
    const [out] = await albumsFromCatalog(
      [pick({})],
      catalog({ id: 'apple:42', title: 'Record', kind: 'album', coverUrl: 'https://c/x.jpg' }),
    )
    expect(out?.releaseGroupMbid).toBe('apple:42')
    expect(out?.suggestedAlbum).toMatchObject({
      releaseGroupId: 'apple:42',
      coverUrl: 'https://c/x.jpg',
    })
  })

  it('drops a pick the catalog lists as live; keeps one it cannot find unless the title says live/hits', async () => {
    const [live] = await albumsFromCatalog(
      [pick({ suggestedAlbum: { title: 'Live on Red Barn Radio' } })],
      catalog({ id: 'apple:7', title: 'Live on Red Barn Radio', kind: 'live' }),
    )
    expect(live?.kind).toBe('artist')
    expect(live?.releaseGroupMbid).toBeUndefined()
    // Not found: kept, unless the title itself says live/compilation.
    const [missing] = await albumsFromCatalog([pick({})], catalog(null))
    expect(missing?.kind).toBe('album')
    const [hits] = await albumsFromCatalog(
      [pick({ suggestedAlbum: { title: 'The Greatest Hits Collection' } })],
      catalog(null),
    )
    expect(hits?.kind).toBe('artist')
  })

  it('leaves picks that already carry a catalog id alone', async () => {
    const c = catalog(null)
    const [out] = await albumsFromCatalog(
      [
        pick({
          releaseGroupMbid: 'apple:1',
          suggestedAlbum: { releaseGroupId: 'apple:1', title: 'X' },
        }),
      ],
      c,
    )
    expect(out?.releaseGroupMbid).toBe('apple:1')
    expect(c.findAlbum).not.toHaveBeenCalled()
  })
})
