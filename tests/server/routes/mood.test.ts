// @vitest-environment node

import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/core/catalog/browse', () => ({
  findAlbum: vi.fn(async () => null),
  findArtistByName: vi.fn(async () => null),
}))
vi.mock('@/db/queries/library-ownership', () => ({
  findOwnedAlbumsByName: vi.fn(async () => new Set()),
}))

import { findAlbum, findArtistByName } from '@/core/catalog/browse'
import { findOwnedAlbumsByName } from '@/db/queries/library-ownership'
import { type MoodDeps, moodRoutes } from '@/server/routes/mood'

const mockFindAlbum = vi.mocked(findAlbum)
const mockFindArtist = vi.mocked(findArtistByName)
const mockOwned = vi.mocked(findOwnedAlbumsByName)

function makeDeps(overrides: Partial<MoodDeps> = {}): MoodDeps {
  return {
    db: {} as MoodDeps['db'],
    getSettings: vi.fn().mockResolvedValue({
      aiProvider: 'openai',
      aiModel: 'gpt-4o-mini',
      aiApiKey: 'test-key',
      aiBaseUrl: null,
    }),
    providerRegistry: {
      create: vi.fn().mockResolvedValue({
        getRecommendations: vi.fn().mockResolvedValue([
          {
            artistName: 'Grouper',
            reasoning: 'Ambient folk artist known for hazy textures.',
            confidence: 0.87,
            genres: ['ambient', 'drone'],
            suggestedAlbum: 'Dragging a Dead Deer Up a Hill',
          },
        ]),
        testConnection: vi.fn(),
      }),
    } as unknown as MoodDeps['providerRegistry'],
    ...overrides,
  }
}

describe('POST /api/v1/mood/discover', () => {
  it('returns AI recommendations for mood query', async () => {
    const deps = makeDeps()
    const app = new Hono()
    app.route('/', moodRoutes(deps))

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dark ambient with field recordings' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { results: unknown[] }
    expect(body.results).toHaveLength(1)
  })

  it('rejects empty query', async () => {
    const app = new Hono()
    app.route('/', moodRoutes(makeDeps()))

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '' }),
    })
    expect(res.status).toBe(400)
  })

  it('rejects when AI provider not configured', async () => {
    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          getSettings: vi.fn().mockResolvedValue({ aiProvider: null, aiModel: null }),
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'chill vibes' }),
    })
    expect(res.status).toBe(400)
  })

  it('returns 502 with provider detail when the AI call fails', async () => {
    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          providerRegistry: {
            create: vi.fn().mockResolvedValue({
              getRecommendations: vi
                .fn()
                .mockRejectedValue(new Error('client error 404: model "gpt-4o-mini" not found')),
              testConnection: vi.fn(),
            }),
          } as unknown as MoodDeps['providerRegistry'],
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'chill vibes' }),
    })

    expect(res.status).toBe(502)
    const body = (await res.json()) as { title: string }
    expect(body.title).toContain('openai/gpt-4o-mini')
    expect(body.title).toContain('client error 404')
  })

  it('marks an already-owned suggestion instead of dropping it from the results', async () => {
    // Ownership comes from the synced library, matched by artist and album name.
    mockOwned.mockResolvedValueOnce(new Set(['x']))

    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          getSettings: vi.fn().mockResolvedValue({
            aiProvider: 'openai',
            aiModel: 'gpt-4o-mini',
            aiApiKey: 'test-key',
          }),
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dark ambient with field recordings' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      results: Array<{ artistName: string; alreadyOwned: boolean }>
    }
    // Still in the response (not filtered out), just flagged.
    expect(body.results).toHaveLength(1)
    expect(body.results[0]).toMatchObject({ artistName: 'Grouper', alreadyOwned: true })
  })

  it("uses the suggested album's cover from the music catalog", async () => {
    mockFindAlbum.mockResolvedValueOnce({
      id: 'apple:1',
      title: 'Dragging a Dead Deer Up a Hill',
      artistName: 'Grouper',
      kind: 'album',
      coverUrl: 'https://covers/right.jpg',
    })

    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          getSettings: vi.fn().mockResolvedValue({
            aiProvider: 'openai',
            aiModel: 'gpt-4o-mini',
            aiApiKey: 'test-key',
          }),
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dark ambient with field recordings' }),
    })

    const body = (await res.json()) as { results: Array<{ coverUrl?: string }> }
    expect(body.results[0]?.coverUrl).toBe('https://covers/right.jpg')
    expect(mockFindAlbum).toHaveBeenCalledWith('Grouper', 'Dragging a Dead Deer Up a Hill')
  })

  it("falls back to the artist's photo when there is no suggestedAlbum", async () => {
    mockFindArtist.mockResolvedValueOnce({
      id: 'apple:2',
      name: 'Grouper',
      genres: [],
      imageUrl: 'https://photos/grouper.jpg',
    })

    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          providerRegistry: {
            create: vi.fn().mockResolvedValue({
              getRecommendations: vi.fn().mockResolvedValue([
                {
                  artistName: 'Grouper',
                  reasoning: 'Ambient folk artist known for hazy textures.',
                  confidence: 0.87,
                  genres: ['ambient', 'drone'],
                },
              ]),
              testConnection: vi.fn(),
            }),
          } as unknown as MoodDeps['providerRegistry'],
          getSettings: vi.fn().mockResolvedValue({
            aiProvider: 'openai',
            aiModel: 'gpt-4o-mini',
            aiApiKey: 'test-key',
          }),
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'chill vibes' }),
    })

    const body = (await res.json()) as { results: Array<{ coverUrl?: string }> }
    expect(body.results[0]?.coverUrl).toBe('https://photos/grouper.jpg')
  })

  it('streams NDJSON results as the provider produces them when asked', async () => {
    const recs = [
      { artistName: 'Grouper', reasoning: 'r', confidence: 0.9, genres: ['ambient'] },
      { artistName: 'Tim Hecker', reasoning: 'r', confidence: 0.8, genres: ['drone'] },
    ]
    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          providerRegistry: {
            create: vi.fn().mockResolvedValue({
              getRecommendations: vi.fn(),
              streamRecommendations: vi.fn(async (_p: unknown, onRec: (r: unknown) => void) => {
                for (const r of recs) onRec(r)
                return recs
              }),
              testConnection: vi.fn(),
            }),
          } as unknown as MoodDeps['providerRegistry'],
        }),
      ),
    )

    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ query: 'dark ambient' }),
    })
    expect(res.headers.get('content-type')).toContain('application/x-ndjson')
    const events = (await res.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; result?: { artistName: string } })
    expect(events.filter((e) => e.type === 'result').map((e) => e.result?.artistName)).toEqual([
      'Grouper',
      'Tim Hecker',
    ])
    expect(events.at(-1)).toEqual({ type: 'done', count: 2 })
  })

  it('falls back to the one-shot call when streaming fails before any result', async () => {
    const getRecommendations = vi
      .fn()
      .mockResolvedValue([{ artistName: 'Eno', reasoning: 'r', confidence: 0.9, genres: [] }])
    const app = new Hono()
    app.route(
      '/',
      moodRoutes(
        makeDeps({
          providerRegistry: {
            create: vi.fn().mockResolvedValue({
              getRecommendations,
              streamRecommendations: vi.fn().mockRejectedValue(new Error('no streaming here')),
              testConnection: vi.fn(),
            }),
          } as unknown as MoodDeps['providerRegistry'],
        }),
      ),
    )
    const res = await app.request('/api/v1/mood/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ query: 'ambient' }),
    })
    const text = await res.text()
    expect(text).toContain('"artistName":"Eno"')
    expect(getRecommendations).toHaveBeenCalledTimes(1)
  })
})
