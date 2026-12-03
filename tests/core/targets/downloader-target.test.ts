// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createDownloaderTarget } from '@/core/targets/downloader'

function deps() {
  return {
    planAlbumByTitle: vi.fn(async (r: { title: string }) =>
      r.title === 'Owned'
        ? { outcome: 'owned' }
        : { outcome: 'queued', downloadId: Number(r.title.replace(/\D/g, '')) || 1 },
    ),
    planCatalogAlbum: vi.fn(async (r: { catalogAlbumId: string }) => ({
      outcome: 'queued',
      downloadId: Number(r.catalogAlbumId.replace(/\D/g, '')) || 1,
    })),
    // From Apple Music.
    studioAlbums: vi.fn(async () => [
      { catalogAlbumId: 'apple:1', title: 'A' },
      { catalogAlbumId: 'apple:2', title: 'B' },
    ]),
    follow: vi.fn(async () => {}),
    unfollow: vi.fn(async () => {}),
    cancelDownload: vi.fn(async () => {}),
    cancelArtistDownloads: vi.fn(async () => 2),
    otherArtistRequestOpen: vi.fn(async () => false),
    testConnection: vi.fn(),
  }
}
const MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
const artist = { mbid: MBID, name: 'Artist' }

describe('downloader request target', () => {
  it('finds an older album (no catalog id) by artist and title, linked to the request', async () => {
    const d = deps()
    const res = await createDownloaderTarget(d).addAlbum?.(
      { artistMbid: 'a1', artistName: 'Artist', releaseGroupMbid: 'rg', title: 'Album 7' },
      { requestId: 5, userId: 2 },
    )
    expect(res).toMatchObject({ success: true, externalId: 7 })
    expect(d.planAlbumByTitle).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Album 7', requestId: 5, requestedByUserId: 2 }),
    )
  })

  it("falls back to artist and title when the catalog id's service can't answer", async () => {
    const d = deps()
    d.planCatalogAlbum.mockRejectedValueOnce(new Error('Apple Music is rate-limiting requests'))
    const res = await createDownloaderTarget(d).addAlbum?.(
      {
        artistMbid: '',
        artistName: 'Artist',
        releaseGroupMbid: '',
        catalogAlbumId: 'apple:1',
        title: 'Album 8',
      },
      { requestId: 5 },
    )
    expect(res).toMatchObject({ success: true, externalId: 8 })

    // Gone from that service: same fallback.
    d.planCatalogAlbum.mockResolvedValueOnce({ outcome: 'unknown' } as never)
    expect(
      await createDownloaderTarget(d).addAlbum?.(
        {
          artistMbid: '',
          artistName: 'Artist',
          releaseGroupMbid: '',
          catalogAlbumId: 'apple:1',
          title: 'Album 9',
        },
        {},
      ),
    ).toMatchObject({ success: true, externalId: 9 })

    // No title to fall back on: the error stands.
    d.planCatalogAlbum.mockRejectedValueOnce(new Error('boom'))
    expect(
      await createDownloaderTarget(d).addAlbum?.(
        { artistMbid: '', artistName: 'Artist', releaseGroupMbid: '', catalogAlbumId: 'apple:1' },
        {},
      ),
    ).toMatchObject({ success: false, error: 'boom' })
  })

  it('fails an album with neither a catalog id nor a title', async () => {
    const d = deps()
    const res = await createDownloaderTarget(d).addAlbum?.(
      { artistMbid: 'a1', artistName: 'Artist', releaseGroupMbid: 'rg7' },
      {},
    )
    expect(res?.success).toBe(false)
    expect(d.planAlbumByTitle).not.toHaveBeenCalled()
  })

  it('queues an album found in Search by its catalog id', async () => {
    const d = deps()
    const res = await createDownloaderTarget(d).addAlbum?.(
      { artistMbid: '', artistName: 'Artist', releaseGroupMbid: '', catalogAlbumId: 'apple:9' },
      { requestId: 5 },
    )
    expect(res).toMatchObject({ success: true, externalId: 9 })
    expect(d.planCatalogAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ catalogAlbumId: 'apple:9', requestId: 5 }),
    )
    expect(d.planAlbumByTitle).not.toHaveBeenCalled()
  })

  it('maps artist monitor options: none / selected / all / new', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.addArtist?.(artist, { monitorOption: 'none' })
    expect(d.planAlbumByTitle).not.toHaveBeenCalled()

    await t.addArtist?.(artist, { monitorOption: 'selected', selectedAlbumIds: ['apple:3'] })
    expect(d.planCatalogAlbum).toHaveBeenCalledTimes(1)

    // The whole discography comes from Apple Music.
    await t.addArtist?.(artist, { monitorOption: 'all' })
    expect(d.studioAlbums).toHaveBeenCalledWith(artist)
    expect(d.planCatalogAlbum).toHaveBeenCalledTimes(3)

    const followed = await t.addArtist?.(artist, { monitorOption: 'new', userId: 4 })
    expect(d.follow).toHaveBeenCalledWith(artist, 4, { newReleases: 'auto' })
    await t.addArtist?.(artist, { monitorOption: 'new_ask', userId: 4 })
    expect(d.follow).toHaveBeenLastCalledWith(artist, 4, { newReleases: 'ask' })
    expect(followed?.success).toBe(true)
  })

  it('cancels: an album by download id, an artist by unfollowing and stopping its downloads', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.cancelAlbum?.(12, { requestId: 5 })
    expect(d.cancelDownload).toHaveBeenCalledWith(12, 5)
    await t.cancelArtist?.(`artist:${MBID}|Artist`, { requestId: 5 })
    expect(d.unfollow).toHaveBeenCalledWith(MBID)
    expect(d.cancelArtistDownloads).toHaveBeenCalledWith({
      mbid: MBID,
      name: 'Artist',
      requestId: 5,
    })
    // An artist from Search (no MusicBrainz id).
    await t.cancelArtist?.('artist:apple:657515|Radiohead')
    expect(d.unfollow).toHaveBeenCalledWith('apple:657515')
    expect(d.cancelArtistDownloads).toHaveBeenCalledWith({
      mbid: undefined,
      name: 'Radiohead',
      requestId: undefined,
    })
  })

  it("leaves the follow and downloads alone while someone else's request wants the artist", async () => {
    const d = deps()
    d.otherArtistRequestOpen = vi.fn(async () => true)
    const res = await createDownloaderTarget(d).cancelArtist?.(`artist:${MBID}|Artist`, {
      requestId: 5,
    })
    expect(res?.success).toBe(true)
    expect(d.otherArtistRequestOpen).toHaveBeenCalledWith('Artist', 5)
    expect(d.unfollow).not.toHaveBeenCalled()
    expect(d.cancelArtistDownloads).not.toHaveBeenCalled()
  })
})

describe('artists with no albums', () => {
  it('falls back to the whole catalog when a whole-artist request selected nothing', async () => {
    const d = deps()
    const res = await createDownloaderTarget(d).addArtist?.(artist, {
      monitorOption: 'selected',
      selectedAlbumIds: [],
    })
    expect(d.studioAlbums).toHaveBeenCalled()
    expect(d.planCatalogAlbum).toHaveBeenCalledTimes(2)
    expect(res?.success).toBe(true)
  })

  it('fails clearly instead of "dispatching" nothing', async () => {
    const d = { ...deps(), studioAlbums: vi.fn(async () => []) }
    const res = await createDownloaderTarget(d).addArtist?.(artist, { monitorOption: 'all' })
    expect(res).toMatchObject({ success: false })
    expect(res?.error).toMatch(/no releases/)
  })
})
