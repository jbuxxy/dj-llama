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
    expect(d.requestAlbum).toHaveBeenCalledTimes(1)
    expect(d.requestAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ catalogAlbumId: 'apple:OK Computer', artistName: 'Radiohead' }),
    )
    expect(result).toMatchObject({ requested: 1, notFound: 1 })
    expect(result.notFoundExamples).toEqual(['Nobody — Unlisted'])
  })

  it('caps a trial run', async () => {
    const d = deps()
    await runLidarrImport(reader(), d, { limit: 1 })
    expect(d.findAlbum).toHaveBeenCalledTimes(1)
  })
})
