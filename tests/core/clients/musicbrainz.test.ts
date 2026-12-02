// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMusicBrainzClient } from '@/core/clients/musicbrainz'
import { VERSION } from '@/version'

// ---------------------------------------------------------------------------
// Mock fetch globally so nothing ever hits a real server.
// ---------------------------------------------------------------------------
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

// Mock p-queue so the rate-limiter queue is transparent in most tests.
// The queue factory is replaced with an implementation that just calls the
// function immediately (no queuing/delay).
vi.mock('p-queue', () => {
  const mockAdd = vi.fn((fn: () => unknown) => fn())
  const MockPQueue = vi.fn().mockImplementation(function (this: { add: typeof mockAdd }) {
    this.add = mockAdd
  })
  ;(MockPQueue as unknown as { mockAdd: typeof mockAdd }).mockAdd = mockAdd
  return { default: MockPQueue }
})

const { default: PQueue } = await import('p-queue')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const MB_BASE = 'https://musicbrainz.org/ws/2'
const USER_AGENT = `DJLlama/${VERSION} (https://github.com/jbuxxy/dj-llama)`

const MOCK_ARTIST_MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createMusicBrainzClient', () => {
  describe('p-queue rate limiter configuration', () => {
    it('creates a shared PQueue with concurrency:1, interval:1150, intervalCap:1', async () => {
      vi.resetModules()
      const { default: FreshPQueue } = await import('p-queue')
      await import('@/core/clients/musicbrainz')
      expect(FreshPQueue).toHaveBeenCalledWith({
        concurrency: 1,
        interval: 1150,
        intervalCap: 1,
      })
    })

    it('shares one queue across all clients instead of one per client', () => {
      // Queue is constructed once at module load; creating clients must not
      // construct new queues (else concurrent runs exceed MB's 1 req/s ceiling).
      createMusicBrainzClient()
      createMusicBrainzClient()
      expect(PQueue).not.toHaveBeenCalled()
    })
  })

  describe('User-Agent header', () => {
    it('contains the current package.json version', () => {
      expect(USER_AGENT).toMatch(/^DJLlama\/\d+\.\d+\.\d+/)
      expect(USER_AGENT).toContain(VERSION)
    })

    it('sends the correct User-Agent', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)

      expect(mockFetch).toHaveBeenCalledOnce()
      const [, options] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect((options.headers as Record<string, string>)['User-Agent']).toBe(USER_AGENT)
    })
  })

  describe('rate limiter - queue integration', () => {
    const sharedAdd = (PQueue as unknown as { mockAdd: ReturnType<typeof vi.fn> }).mockAdd

    it('routes getReleaseGroups through the shared queue', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)
      expect(sharedAdd).toHaveBeenCalledOnce()
    })
  })

  describe('getReleaseGroups(artistMbid)', () => {
    const MOCK_RG_RESPONSE = {
      'release-groups': [
        {
          id: 'rg-1',
          title: 'OK Computer',
          'primary-type': 'Album',
          'first-release-date': '1997-05-21',
        },
        {
          id: 'rg-2',
          title: 'Kid A',
          'primary-type': 'Album',
          'first-release-date': '2000-10-02',
        },
        {
          id: 'rg-3',
          title: 'Creep',
          'primary-type': 'Single',
          'first-release-date': '1992-09-21',
        },
        {
          id: 'rg-4',
          title: 'My Iron Lung EP',
          'primary-type': 'EP',
          'first-release-date': '1994-10-03',
        },
        {
          id: 'rg-5',
          title: 'No Primary Type Release',
          'first-release-date': '2020-01-01',
        },
        {
          id: 'rg-6',
          title: 'No Date Single',
          'primary-type': 'Single',
        },
      ],
    }

    it('GETs /release-group/ with a Lucene query, fmt, and limit params', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const [url] = mockFetch.mock.calls[0] as [string]
      expect(url).toContain(`${MB_BASE}/release-group/?`)
      expect(url).toContain('fmt=json')
      expect(url).toContain('limit=100')
    })

    it('scopes the query to the artist mbid and excludes secondary types', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const [url] = mockFetch.mock.calls[0] as [string]
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '')
      expect(query).toContain(`arid:${MOCK_ARTIST_MBID}`)
      expect(query).toContain('NOT secondarytype:*')
    })

    it('defaults the primary-type filter to Album/EP (no singles)', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const [url] = mockFetch.mock.calls[0] as [string]
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '')
      expect(query).toContain('primarytype:Album')
      expect(query).toContain('primarytype:Ep')
      expect(query).not.toContain('primarytype:Single')
    })

    it('includes singles when explicitly requested (e.g. library reconciliation)', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID, ['Album', 'EP', 'Single'])

      const [url] = mockFetch.mock.calls[0] as [string]
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '')
      expect(query).toContain('primarytype:Single')
    })

    it('narrows the type filter to album when requested', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID, ['album'])

      const [url] = mockFetch.mock.calls[0] as [string]
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '')
      expect(query).toContain('primarytype:Album')
      expect(query).not.toContain('primarytype:Ep')
      expect(query).not.toContain('primarytype:Single')
    })

    it('returns correctly shaped MBReleaseGroup array', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse(MOCK_RG_RESPONSE))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)

      expect(result).toHaveLength(6)
      expect(result[0]).toMatchObject({
        id: 'rg-1',
        title: 'OK Computer',
        type: 'Album',
        firstReleaseDate: '1997-05-21',
      })
    })

    it('maps missing primary-type to "Other"', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse(MOCK_RG_RESPONSE))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const noType = result.find((rg) => rg.id === 'rg-5')
      expect(noType?.type).toBe('Other')
    })

    it('maps missing first-release-date to undefined', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse(MOCK_RG_RESPONSE))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const noDate = result.find((rg) => rg.id === 'rg-6')
      expect(noDate?.firstReleaseDate).toBeUndefined()
    })

    it('returns empty array when release-groups is missing from response', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({}))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)
      expect(result).toEqual([])
    })

    it('returns empty array when release-groups is empty', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)
      expect(result).toEqual([])
    })

    it('throws on non-ok HTTP response', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }),
      )
      const client = createMusicBrainzClient()
      await expect(client.getReleaseGroups(MOCK_ARTIST_MBID)).rejects.toThrow(/404/)
    })

    it('sends User-Agent header', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ 'release-groups': [] }))
      const client = createMusicBrainzClient()
      await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const [, options] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect((options.headers as Record<string, string>)['User-Agent']).toBe(USER_AGENT)
    })

    it('maps all standard release types correctly', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse(MOCK_RG_RESPONSE))
      const client = createMusicBrainzClient()
      const result = await client.getReleaseGroups(MOCK_ARTIST_MBID)

      const types = result.map((rg) => rg.type)
      expect(types).toContain('Album')
      expect(types).toContain('Single')
      expect(types).toContain('EP')
    })
  })

  describe('retry behavior on transient errors', () => {
    // Fake timers so the exponential backoff sleeps resolve instantly instead
    // of burning seconds of real wall clock per test.
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('retries on 503 and succeeds when upstream recovers', async () => {
      mockFetch.mockResolvedValueOnce(new Response('', { status: 503 }))
      mockFetch.mockResolvedValueOnce(new Response('', { status: 503 }))
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ recordings: [] }))

      const client = createMusicBrainzClient()
      const promise = client.searchRecordingsFreeText('flaky-artist')
      await vi.runAllTimersAsync()
      const result = await promise

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(result).toEqual([])
    })

    it('gives up after max retries and throws the final error', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 503 }))

      const client = createMusicBrainzClient()
      // Attach the rejection expectation before advancing timers so the
      // rejection is never unhandled.
      const assertion = expect(client.searchRecordingsFreeText('always-down')).rejects.toThrow(
        /MusicBrainz HTTP 503/,
      )
      await vi.runAllTimersAsync()
      await assertion
      // 1 initial + 3 retries = 4 total
      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('does not retry on non-transient 4xx', async () => {
      mockFetch.mockResolvedValueOnce(new Response('', { status: 400 }))

      const client = createMusicBrainzClient()
      await expect(client.searchRecordingsFreeText('bad-query')).rejects.toThrow(
        /MusicBrainz HTTP 400/,
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('honors Retry-After header within the cap', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'retry-after': '0' } }),
      )
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ recordings: [] }))

      const client = createMusicBrainzClient()
      const promise = client.searchRecordingsFreeText('rate-limited')
      await vi.runAllTimersAsync()
      const result = await promise

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(result).toEqual([])
    })
  })
})
