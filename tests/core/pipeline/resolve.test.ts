// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { RateLimitedError } from '@/core/clients/audiodb'
import { fetchArtistImage } from '@/core/pipeline/resolve'

describe('fetchArtistImage', () => {
  const MBID = 'mbid-image'

  function makeAudiodb(images: { url?: string; logoUrl?: string } = {}) {
    return {
      getArtistImages: vi.fn().mockResolvedValue(images),
      searchArtistByName: vi.fn().mockResolvedValue({}),
    }
  }

  function makeFanart(images: { url?: string; logoUrl?: string }) {
    return { getArtistImages: vi.fn().mockResolvedValue(images) }
  }

  function makeMusicinfo(images: { url?: string; logoUrl?: string }) {
    return { lookupArtistImages: vi.fn().mockResolvedValue(images) }
  }

  it('short-circuits on AudioDB hit and never invokes fallbacks', async () => {
    const audiodb = makeAudiodb({ url: 'https://audiodb/img.jpg' })
    const fanart = makeFanart({ url: 'https://fanart/img.jpg' })
    const musicinfo = makeMusicinfo({ url: 'https://musicinfo/img.jpg' })

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      fanart as never,
      musicinfo as never,
    )

    expect(result).toEqual({ url: 'https://audiodb/img.jpg', failed: false })
    expect(fanart.getArtistImages).not.toHaveBeenCalled()
    expect(musicinfo.lookupArtistImages).not.toHaveBeenCalled()
  })

  it('returns fanart image when AudioDB misses and only fanart is configured', async () => {
    const audiodb = makeAudiodb({})
    const fanart = makeFanart({ url: 'https://fanart/img.jpg', logoUrl: 'https://fanart/logo.png' })

    const result = await fetchArtistImage(MBID, 'Test Artist', audiodb as never, fanart as never)

    expect(result).toEqual({
      url: 'https://fanart/img.jpg',
      logoUrl: 'https://fanart/logo.png',
      failed: false,
    })
    expect(fanart.getArtistImages).toHaveBeenCalledWith(MBID)
  })

  it('prefers fanart over musicinfo when both return images (priority preserved despite concurrency)', async () => {
    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      makeAudiodb({}) as never,
      makeFanart({ url: 'https://fanart/img.jpg' }) as never,
      makeMusicinfo({ url: 'https://musicinfo/img.jpg' }) as never,
    )

    expect(result.url).toBe('https://fanart/img.jpg')
  })

  it('falls through to musicinfo without an unhandled rejection when fanart throws', async () => {
    const fanart = { getArtistImages: vi.fn().mockRejectedValue(new Error('fanart down')) }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      makeAudiodb({}) as never,
      fanart as never,
      makeMusicinfo({ url: 'https://musicinfo/img.jpg' }) as never,
    )

    expect(result.url).toBe('https://musicinfo/img.jpg')
    expect(warn).toHaveBeenCalledWith(
      `[resolve] fanart.tv image lookup failed for ${MBID}:`,
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('does not cache a partial miss when another provider fails', async () => {
    const fanart = { getArtistImages: vi.fn().mockRejectedValue(new Error('fanart down')) }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      makeAudiodb({}) as never,
      fanart as never,
    )

    expect(result).toEqual({ failed: false })
    warn.mockRestore()
  })

  it('does not cache fallback misses when AudioDB was rate-limited', async () => {
    const audiodb = {
      getArtistImages: vi.fn().mockRejectedValue(new RateLimitedError()),
      searchArtistByName: vi.fn(),
    }

    const result = await fetchArtistImage(MBID, 'Test Artist', audiodb as never, null, null)

    expect(result).toEqual({ failed: false })
  })

  it('does not share a negative cache when a user-scoped fallback misses', async () => {
    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      makeAudiodb({}) as never,
      makeFanart({}) as never,
      makeMusicinfo({}) as never,
    )

    expect(result).toEqual({ failed: false })
  })

  it('reports failed when AudioDB is the only configured source and misses', async () => {
    const result = await fetchArtistImage(MBID, 'Test Artist', makeAudiodb({}) as never)

    expect(result).toEqual({ failed: true })
  })
})
