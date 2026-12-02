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
    studioAlbums: vi.fn(async () => [
      { id: 'rg1', title: 'A' },
      { id: 'rg2', title: 'B' },
    ]),
    follow: vi.fn(async () => {}),
    unfollow: vi.fn(async () => {}),
    cancelDownload: vi.fn(async () => {}),
    cancelArtistDownloads: vi.fn(async () => 2),
    testConnection: vi.fn(),
  }
}
const artist = { mbid: 'a1', name: 'Artist' }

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

  it('maps artist monitor options: none / selected / all / new', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.addArtist?.(artist, { monitorOption: 'none' })
    expect(d.planAlbum).not.toHaveBeenCalled()

    await t.addArtist?.(artist, { monitorOption: 'selected', selectedAlbumIds: ['rg3'] })
    expect(d.planAlbum).toHaveBeenCalledTimes(1)

    await t.addArtist?.(artist, { monitorOption: 'all' })
    expect(d.planAlbum).toHaveBeenCalledTimes(3)

    const followed = await t.addArtist?.(artist, { monitorOption: 'new', userId: 4 })
    expect(d.follow).toHaveBeenCalledWith(artist, 4)
    expect(followed?.success).toBe(true)
  })

  it('cancels: an album by download id, an artist by unfollowing and stopping its downloads', async () => {
    const d = deps()
    const t = createDownloaderTarget(d)
    await t.unmonitorAlbum?.(12)
    expect(d.cancelDownload).toHaveBeenCalledWith(12)
    await t.removeArtist?.('artist:a1')
    expect(d.unfollow).toHaveBeenCalledWith('a1')
    expect(d.cancelArtistDownloads).toHaveBeenCalledWith('a1')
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
    expect(d.planAlbum).toHaveBeenCalledTimes(2)
    expect(res?.success).toBe(true)
  })

  it('fails clearly instead of "dispatching" nothing', async () => {
    const d = { ...deps(), studioAlbums: vi.fn(async () => []) }
    const res = await createDownloaderTarget(d).addArtist?.(artist, { monitorOption: 'all' })
    expect(res).toMatchObject({ success: false })
    expect(res?.error).toMatch(/no releases/)
  })
})
