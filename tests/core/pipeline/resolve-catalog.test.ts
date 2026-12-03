// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { ArtistIdentityService } from '@/core/catalog/artist-identity'
import { resolveTrackViaCatalog, resolveViaCatalog } from '@/core/pipeline/resolve-catalog'

const identity: ArtistIdentityService = {
  identify: vi.fn(async (name: string) => ({
    artistKey: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
    name,
    genres: ['rock'],
    imageUrl: 'https://img/a.jpg',
    streamingUrls: {},
  })),
}

function deps(over = {}) {
  return {
    identity,
    albums: {
      findAlbum: vi.fn(async () => ({
        id: 'apple:1',
        title: 'OK Computer',
        kind: 'album' as const,
      })),
      newestStudioAlbum: vi.fn(async () => ({
        id: 'apple:2',
        title: 'Newest',
        kind: 'album' as const,
      })),
    },
    resolveRecording: vi.fn(async () => null),
    ...over,
  }
}

describe('resolveViaCatalog', () => {
  it('turns an artist suggestion into its suggested album from the catalog', async () => {
    const [r] = await resolveViaCatalog(
      [{ name: 'Radiohead', similarityScore: 0.9, source: 'ai', suggestedAlbum: 'OK Computer' }],
      deps(),
    )
    expect(r).toMatchObject({
      kind: 'album',
      releaseGroupMbid: 'apple:1',
      imageUrl: 'https://img/a.jpg',
    })
  })

  it('falls back to the newest studio album when the suggestion is live or unknown', async () => {
    const d = deps({
      albums: {
        findAlbum: vi.fn(async () => ({ id: 'apple:9', title: 'Live', kind: 'live' as const })),
        newestStudioAlbum: vi.fn(async () => ({
          id: 'apple:2',
          title: 'Newest',
          kind: 'album' as const,
        })),
      },
    })
    const [r] = await resolveViaCatalog(
      [
        {
          name: 'Radiohead',
          similarityScore: 0.9,
          source: 'ai',
          suggestedAlbum: 'Live at Glastonbury',
        },
      ],
      d,
    )
    expect(r?.releaseGroupMbid).toBe('apple:2')
  })

  it('keeps missing-album suggestions that already name a catalog album', async () => {
    const d = deps()
    const [r] = await resolveViaCatalog(
      [
        {
          name: 'Radiohead',
          musicbrainzId: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
          similarityScore: 0.7,
          source: 'gap-fill',
          suggestedAlbum: 'Kid A',
          releaseGroupMbid: 'apple:5',
        },
      ],
      d,
    )
    expect(r?.releaseGroupMbid).toBe('apple:5')
    expect(d.albums.findAlbum).not.toHaveBeenCalled()
  })
})

describe('resolveTrackViaCatalog', () => {
  it("recommends the song's original album; drops songs only on singles/compilations", async () => {
    const original = {
      provider: 'apple' as const,
      id: '42',
      title: 'Appetite for Destruction',
      artistName: "Guns N' Roses",
      releaseDate: '1987-07-21',
    }
    const ok = await resolveTrackViaCatalog(
      {
        artistName: "Guns N' Roses",
        trackName: "Sweet Child O' Mine",
        similarityScore: 1,
        source: 'ai',
      },
      deps({ resolveRecording: vi.fn(async () => ({ originalAlbum: original })) }) as never,
    )
    expect(ok?.releaseGroupMbid).toBe('apple:42')
    const comp = await resolveTrackViaCatalog(
      { artistName: 'X', trackName: 'Y', similarityScore: 1, source: 'ai' },
      deps({
        resolveRecording: vi.fn(async () => ({
          originalAlbum: { ...original, isCompilation: true },
        })),
      }) as never,
    )
    expect(comp).toBeNull()
  })
})
