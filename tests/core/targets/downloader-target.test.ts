// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createDownloaderTarget } from '@/core/targets/downloader'

function deps() {
  return {
    planAlbum: vi.fn(async (r: { releaseGroupMbid: string }) =>
      r.releaseGroupMbid === 'owned'
        ? { outcome: 'owned' }
        : { outcome: 'queued', downloadId: Number(r.releaseGroupMbid.replace(/\D/g, '')) || 1 },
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
  it('queues an album request, linked to the request and requester', async () => {
    const d = deps()
    const res = await createDownloaderTarget(d).addAlbum?.(
      { artistMbid: 'a1', artistName: 'Artist', releaseGroupMbid: 'rg7' },
      { requestId: 5, userId: 2 },
    )
    expect(res).toMatchObject({ success: true, externalId: 7 })
    expect(d.planAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ releaseGroupMbid: 'rg7', requestId: 5, requestedByUserId: 2 }),
    )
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
    expect(d.planAlbum).not.toHaveBeenCalled()
  })

  it('maps artist monitor options: none / selected / all / new', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.addArtist?.(artist, { monitorOption: 'none' })
    expect(d.planAlbum).not.toHaveBeenCalled()

    await t.addArtist?.(artist, { monitorOption: 'selected', selectedAlbumIds: ['rg3'] })
    expect(d.planAlbum).toHaveBeenCalledTimes(1)

    // The whole discography comes from Apple Music.
    await t.addArtist?.(artist, { monitorOption: 'all' })
    expect(d.studioAlbums).toHaveBeenCalledWith(artist)
    expect(d.planCatalogAlbum).toHaveBeenCalledTimes(2)
    expect(d.planAlbum).toHaveBeenCalledTimes(1)

    const followed = await t.addArtist?.(artist, { monitorOption: 'new', userId: 4 })
    expect(d.follow).toHaveBeenCalledWith(artist, 4)
    expect(followed?.success).toBe(true)
  })

  it('cancels: an album by download id, an artist by unfollowing and stopping its downloads', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.unmonitorAlbum?.(12, { requestId: 5 })
    expect(d.cancelDownload).toHaveBeenCalledWith(12, 5)
    await t.removeArtist?.(`artist:${MBID}|Artist`, { requestId: 5 })
    expect(d.unfollow).toHaveBeenCalledWith(MBID)
    expect(d.cancelArtistDownloads).toHaveBeenCalledWith({
      mbid: MBID,
      name: 'Artist',
      requestId: 5,
    })
    // An artist from Search (no MusicBrainz id).
    await t.removeArtist?.('artist:apple:657515|Radiohead')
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
    const res = await createDownloaderTarget(d).removeArtist?.(`artist:${MBID}|Artist`, {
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
