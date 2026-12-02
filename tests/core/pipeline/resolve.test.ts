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

  function makeLidarr(images: Array<{ coverType: string; remoteUrl?: string }>) {
    return {
      lookupArtist: vi.fn().mockResolvedValue([{ images }]),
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
    const lidarr = makeLidarr([{ coverType: 'poster', remoteUrl: 'https://lidarr/img.jpg' }])
    const fanart = makeFanart({ url: 'https://fanart/img.jpg' })
    const musicinfo = makeMusicinfo({ url: 'https://musicinfo/img.jpg' })

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      fanart as never,
      musicinfo as never,
    )

    expect(result).toEqual({ url: 'https://audiodb/img.jpg', failed: false })
    expect(audiodb.getArtistImages).toHaveBeenCalledTimes(1)
    expect(lidarr.lookupArtist).not.toHaveBeenCalled()
    expect(fanart.getArtistImages).not.toHaveBeenCalled()
    expect(musicinfo.lookupArtistImages).not.toHaveBeenCalled()
  })

  it('returns fanart image when AudioDB misses and only fanart is configured', async () => {
    const audiodb = makeAudiodb({})
    const fanart = makeFanart({ url: 'https://fanart/img.jpg', logoUrl: 'https://fanart/logo.png' })

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      null,
      fanart as never,
      null,
    )

    expect(result).toEqual({
      url: 'https://fanart/img.jpg',
      logoUrl: 'https://fanart/logo.png',
      failed: false,
    })
    expect(fanart.getArtistImages).toHaveBeenCalledWith(MBID)
  })

  it('prefers Lidarr over fanart when both return images (priority preserved despite concurrency)', async () => {
    const audiodb = makeAudiodb({})
    const lidarr = makeLidarr([{ coverType: 'poster', remoteUrl: 'https://lidarr/img.jpg' }])
    const fanart = makeFanart({ url: 'https://fanart/img.jpg' })

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      fanart as never,
      null,
    )

    expect(result.url).toBe('https://lidarr/img.jpg')
    expect(result.failed).toBe(false)
  })

  it('falls through to fanart without an unhandled rejection when Lidarr throws', async () => {
    const audiodb = makeAudiodb({})
    const lidarr = { lookupArtist: vi.fn().mockRejectedValue(new Error('lidarr down')) }
    const fanart = makeFanart({ url: 'https://fanart/img.jpg' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      fanart as never,
      null,
    )

    expect(result.url).toBe('https://fanart/img.jpg')
    expect(result.failed).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      `[resolve] Lidarr image lookup failed for ${MBID}:`,
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('does not cache a partial miss when another shared provider fails', async () => {
    const audiodb = makeAudiodb({})
    const lidarr = { lookupArtist: vi.fn().mockRejectedValue(new Error('lidarr down')) }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      null,
      null,
    )

    expect(result).toEqual({ failed: false })
    warn.mockRestore()
  })

  it('does not cache fallback misses when AudioDB was rate-limited', async () => {
    const audiodb = {
      getArtistImages: vi.fn().mockRejectedValue(new RateLimitedError()),
      searchArtistByName: vi.fn(),
    }
    const lidarr = makeLidarr([])

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      null,
      null,
    )

    expect(result).toEqual({ failed: false })
  })

  it('does not share a negative cache when a user-scoped fallback misses', async () => {
    const audiodb = makeAudiodb({})
    const lidarr = makeLidarr([])
    const fanart = makeFanart({})
    const musicinfo = makeMusicinfo({})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      audiodb as never,
      lidarr as never,
      fanart as never,
      musicinfo as never,
    )

    expect(result).toEqual({ failed: false })
  })

  it('reports failed when AudioDB is the only configured source and misses', async () => {
    const audiodb = makeAudiodb({})

    const result = await fetchArtistImage(MBID, 'Test Artist', audiodb as never)

    expect(result).toEqual({ failed: true })
  })

  it('does not create a shared negative cache from user-scoped provider misses', async () => {
    const lidarr = makeLidarr([])
    const fanart = makeFanart({})

    const result = await fetchArtistImage(
      MBID,
      'Test Artist',
      null,
      lidarr as never,
      fanart as never,
      null,
    )

    expect(result).toEqual({ failed: false })
  })
})
