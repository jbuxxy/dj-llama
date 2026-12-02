// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cachedCatalog,
  clearCatalogCache,
  setCatalogCacheStore,
  ttlFor,
} from '@/core/catalog/cache'

beforeEach(() => {
  clearCatalogCache()
  setCatalogCacheStore(null)
})

describe('catalog answer cache', () => {
  it('asks the service once, then answers from memory', async () => {
    const load = vi.fn(async () => ({ data: [{ id: '1' }] }))
    await cachedCatalog('apple', '/v1/catalog/us/albums/1', load)
    const again = await cachedCatalog('apple', '/v1/catalog/us/albums/1', load)
    expect(again).toEqual({ data: [{ id: '1' }] })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('shares one request between simultaneous identical lookups', async () => {
    const load = vi.fn(async () => ({ data: [1] }))
    await Promise.all([
      cachedCatalog('deezer', '/album/9', load),
      cachedCatalog('deezer', '/album/9', load),
    ])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('never caches errors', async () => {
    const load = vi
      .fn<() => Promise<{ data: number[] }>>()
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValueOnce({ data: [1] })
    await expect(cachedCatalog('apple', '/v1/catalog/us/albums/2', load)).rejects.toThrow('429')
    await expect(cachedCatalog('apple', '/v1/catalog/us/albums/2', load)).resolves.toEqual({
      data: [1],
    })
  })

  it('reads and writes the Postgres store, keeping empty answers only briefly', async () => {
    const set = vi.fn(async () => {})
    setCatalogCacheStore({ get: async () => null, set })
    await cachedCatalog('apple', '/v1/catalog/us/search?term=x', async () => ({ results: {} }))
    const [, , expiresAt] = set.mock.calls[0] as unknown as [string, unknown, Date]
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(6 * 60 * 60_000)

    clearCatalogCache()
    const stored = { data: [{ id: 's' }] }
    setCatalogCacheStore({
      get: async () => ({ body: stored, expiresAt: new Date(Date.now() + 60_000) }),
      set,
    })
    const load = vi.fn()
    expect(await cachedCatalog('apple', '/v1/catalog/us/albums/3', load)).toEqual(stored)
    expect(load).not.toHaveBeenCalled()
  })

  it('never caches playlists, and keeps discographies shorter than albums', () => {
    expect(ttlFor('apple', '/v1/catalog/us/playlists/pl.1/tracks')).toBeNull()
    expect(ttlFor('youtube', 'playlist PLxyz')).toBeNull()
    expect(ttlFor('apple', '/v1/catalog/us/artists/5/albums?limit=100')).toBeLessThan(
      ttlFor('apple', '/v1/catalog/us/albums/5') as number,
    )
  })
})
