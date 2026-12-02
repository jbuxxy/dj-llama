// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appleCooldownUntil, fetchCatalog } from '@/core/clients/apple-music'

afterEach(() => vi.unstubAllGlobals())

describe('Apple Music rate-limit cooldown', () => {
  it('stops calling Apple after a 429 and fails fast so callers use their fallback', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 429 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchCatalog('/v1/catalog/us/search?term=a', 'tok')).rejects.toMatchObject({
      name: 'AppleRateLimitedError',
    })
    expect(appleCooldownUntil()).toBeGreaterThan(Date.now() + 9 * 60_000)

    // During the cooldown nothing reaches Apple.
    await expect(fetchCatalog('/v1/catalog/us/search?term=b', 'tok')).rejects.toMatchObject({
      name: 'AppleRateLimitedError',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
