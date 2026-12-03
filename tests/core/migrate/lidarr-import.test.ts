// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  type LidarrImportDeps,
  previewLidarrImport,
  runLidarrImport,
} from '@/core/migrate/lidarr-import'

const wanted = [
  { artistName: 'Radiohead', title: 'OK Computer' },
  { artistName: 'Radiohead', title: 'Kid A' },
  { artistName: 'Nobody', title: 'Unlisted' },
  { artistName: 'Portishead', title: 'Dummy' },
]

function reader() {
  return {
    check: vi.fn(async () => ({ version: '2' })),
    wantedAlbums: vi.fn(async () => wanted),
  }
}

function deps(over: Partial<LidarrImportDeps> = {}): LidarrImportDeps {
  return {
    owned: vi.fn(async () => new Set([1])), // Kid A already in the library
    requested: vi.fn(async () => new Set([3])), // Dummy already requested
    findAlbum: vi.fn(async (artistName: string, title: string) =>
      artistName === 'Nobody' ? null : { id: `apple:${title}`, title, artistName },
    ),
    requestAlbum: vi.fn(async () => {}),
    ...over,
  }
}

describe('Lidarr import', () => {
  it('previews counts without searching the catalog', async () => {
    const d = deps()
    const p = await previewLidarrImport(reader(), d)
    expect(p).toMatchObject({
      wanted: 4,
      owned: 1,
      alreadyRequested: 1,
      toFetch: 2,
    })
    expect(d.findAlbum).not.toHaveBeenCalled()
  })

  it('requests what the catalog lists and skips owned and requested albums', async () => {
    const d = deps()
    const result = await runLidarrImport(reader(), d)
    expect(d.requestAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ catalogAlbumId: 'apple:OK Computer', artistName: 'Radiohead' }),
    )
    // Not in any catalog: requested by name, for Soulseek and Usenet.
    expect(d.requestAlbum).toHaveBeenCalledTimes(2)
    expect(d.requestAlbum).toHaveBeenCalledWith({ artistName: 'Nobody', title: 'Unlisted' })
    expect(result).toMatchObject({ requested: 2, uncatalogued: 1, notFound: 0 })
    expect(result.uncataloguedExamples).toEqual(['Nobody — Unlisted'])
  })

  it('splits a bundle into its albums and requests the ones not owned', async () => {
    const r = {
      check: vi.fn(),
      wantedAlbums: vi.fn(async () => [
        { artistName: 'Sheryl Crow', title: '2 for 1: Tuesday Night Music Club + Sheryl Crow' },
      ]),
    }
    const d = deps({
      // The bundle itself isn't owned; of its two albums, the self-titled one is.
      owned: vi.fn(async (albums: unknown[]) =>
        albums.length === 2 ? new Set([1]) : new Set<number>(),
      ),
      requested: vi.fn(async () => new Set<number>()),
      findAlbum: vi.fn(async (artistName: string, title: string) =>
        title.startsWith('2 for 1') ? null : { id: `apple:${title}`, title, artistName },
      ),
    })
    const result = await runLidarrImport(r as never, d)
    expect(d.requestAlbum).toHaveBeenCalledTimes(1)
    expect(d.requestAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ catalogAlbumId: 'apple:Tuesday Night Music Club' }),
    )
    expect(result).toMatchObject({ requested: 1, uncatalogued: 0 })
  })

  it('counts an album that errors as not requested', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d = deps({
      requestAlbum: vi.fn(async () => {
        throw new Error('db down')
      }),
    })
    const result = await runLidarrImport(reader(), d)
    expect(result.notFound).toBe(2)
    expect(result.notFoundExamples).toContain('Nobody — Unlisted')
  })

  it('caps a trial run', async () => {
    const d = deps()
    await runLidarrImport(reader(), d, { limit: 1 })
    expect(d.findAlbum).toHaveBeenCalledTimes(1)
  })
})
