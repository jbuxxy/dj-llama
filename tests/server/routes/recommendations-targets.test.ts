// @vitest-environment node

import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HonoEnv } from '@/server/types'

const mockDeps = {
  db: {} as never,
  getRecommendation: vi.fn(),
  updateRecommendationStatus: vi.fn().mockResolvedValue(undefined),
  rejectRecommendation: vi.fn().mockResolvedValue(1),
  listArtistBlocks: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  removeArtistBlock: vi.fn().mockResolvedValue(true),
  addArtistBlock: vi.fn().mockResolvedValue(undefined),
  bulkUpdateStatus: vi.fn().mockResolvedValue(undefined),
  bulkDelete: vi.fn().mockResolvedValue(0),
  filterOwnedIds: vi.fn(async (ids: number[]) => ids),
  listRecommendations: vi.fn().mockResolvedValue({ items: [], total: 0 }),
  getSettings: vi.fn().mockResolvedValue({ preferences: {} }),
  getUserById: vi.fn().mockResolvedValue(null),
  skyhookWarmer: null,
  getEnabledTargetsForUser: vi.fn().mockResolvedValue([]),
}

const { recommendationRoutes } = await import('@/server/routes/recommendations')

function createTestApp() {
  const app = new Hono<HonoEnv>()
  app.use('*', async (c, next) => {
    c.set('userId', 1)
    await next()
  })
  app.route('/', recommendationRoutes(mockDeps as never))
  return app
}

describe('target-aware approval', () => {
  beforeEach(() => vi.clearAllMocks())

  it('approves without targets - sets status to approved', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('approved')
    expect(mockDeps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'approved',
      expect.objectContaining({ targetActions: {} }),
    )
  })

  it('approves with the downloader target and sets added', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const mockTarget = {
      id: 'downloader-builtin',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 1,
        externalId: 42,
      }),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([mockTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('added')
    expect(mockTarget.addArtist).toHaveBeenCalledWith(
      { mbid: 'mbid-1', name: 'Radiohead' },
      expect.any(Object),
    )
  })

  it('a partial add (some albums not found) is still added and warns', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const mockTarget = {
      id: 'downloader-builtin',
      name: 'Built-in Downloader',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 1,
        externalId: 42,
        warning: '2 queued; 1 not found in any catalog',
      }),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([mockTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('added')
    expect(mockDeps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'added',
      expect.objectContaining({
        targetActions: { 'downloader-builtin': expect.objectContaining({ externalId: 42 }) },
      }),
    )
    // The partial outcome is surfaced, not silent.
    expect(body.targetSummary.warnings).toContain('2 queued; 1 not found in any catalog')
  })

  it('approves with a failing downloader target - sets add_failed', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const mockTarget = {
      id: 'downloader-builtin',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: false,
        targetType: 'downloader',
        targetId: 1,
        error: 'Already exists',
      }),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([mockTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('add_failed')
  })

  it('approves with createPlaylist-only targets - sets approved', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const spotifyTarget = {
      id: 'spotify-playlist-1',
      type: 'spotify-playlist',
      capabilities: ['createPlaylist'],
      createPlaylist: vi.fn(),
      testConnection: vi.fn(),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([spotifyTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('approved')
    expect(mockDeps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'approved',
      expect.objectContaining({ targetActions: {} }),
    )
    expect(spotifyTarget.createPlaylist).not.toHaveBeenCalled()
  })

  it('approves to specific target via targetId', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const target1 = {
      id: 'downloader-builtin',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 1,
        externalId: 42,
      }),
      testConnection: vi.fn(),
    }
    const target2 = {
      id: 'downloader-2',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 2,
        externalId: 99,
      }),
      testConnection: vi.fn(),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([target1, target2])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', targetId: 'downloader-2' }),
    })

    const body = await res.json()
    expect(body.status).toBe('added')
    // Only downloader-2 should be called
    expect(target2.addArtist).toHaveBeenCalled()
    expect(target1.addArtist).not.toHaveBeenCalled()
  })

  it('handles multiple addArtist targets', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const target1 = {
      id: 'downloader-builtin',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 1,
        externalId: 42,
      }),
      testConnection: vi.fn(),
    }
    const target2 = {
      id: 'downloader-2',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 2,
        externalId: 99,
      }),
      testConnection: vi.fn(),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([target1, target2])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('added')
    expect(target1.addArtist).toHaveBeenCalled()
    expect(target2.addArtist).toHaveBeenCalled()
    expect(body.targetActions['downloader-builtin'].status).toBe('added')
    expect(body.targetActions['downloader-2'].status).toBe('added')
  })

  it('bulk approve with addArtist targets', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const mockTarget = {
      id: 'downloader-builtin',
      type: 'downloader',
      capabilities: ['addArtist'],
      addArtist: vi.fn().mockResolvedValue({
        success: true,
        targetType: 'downloader',
        targetId: 1,
        externalId: 42,
      }),
      testConnection: vi.fn(),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([mockTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1], action: 'approve' }),
    })

    const body = await res.json()
    expect(body.results[0].status).toBe('added')
    expect(mockTarget.addArtist).toHaveBeenCalledWith(
      { mbid: 'mbid-1', name: 'Radiohead' },
      expect.any(Object),
    )
  })

  it('multi-item bulk approve answers 202 immediately and finishes in the background', async () => {
    mockDeps.getRecommendation.mockImplementation(async (id: number) => ({
      id,
      artist: { artistKey: `mbid-${id}`, musicbrainzId: `mbid-${id}`, name: `Artist ${id}` },
    }))
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1, 2, 3], action: 'approve' }),
    })

    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ queued: 3 })
    await vi.waitFor(() => expect(mockDeps.updateRecommendationStatus).toHaveBeenCalledTimes(3))
  })

  it('bulk approve without targets marks all as approved', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1], action: 'approve' }),
    })

    const body = await res.json()
    expect(body.results[0].status).toBe('approved')
  })

  it('bulk approve with createPlaylist-only targets marks all as approved', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    const spotifyTarget = {
      id: 'spotify-playlist-1',
      type: 'spotify-playlist',
      capabilities: ['createPlaylist'],
      createPlaylist: vi.fn(),
      testConnection: vi.fn(),
    }
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([spotifyTarget])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1], action: 'approve' }),
    })

    const body = await res.json()
    expect(body.results[0].status).toBe('approved')
    expect(spotifyTarget.createPlaylist).not.toHaveBeenCalled()
  })

  it('returns a per-target summary on partial failure', async () => {
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
    })
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([
      {
        id: 'downloader-builtin',
        type: 'downloader',
        name: 'Downloader Primary',
        capabilities: ['addArtist'],
        addArtist: vi.fn().mockResolvedValue({ success: true, externalId: 42 }),
      },
      {
        id: 'downloader-2',
        type: 'downloader',
        name: 'Downloader Backup',
        capabilities: ['addArtist'],
        addArtist: vi.fn().mockResolvedValue({ success: false, error: 'connection refused' }),
      },
    ])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })

    const body = await res.json()
    expect(body.status).toBe('added')
    expect(body.targetSummary).toEqual({
      total: 2,
      succeeded: 1,
      failed: 1,
      failures: [{ id: 'downloader-2', name: 'Downloader Backup', error: 'connection refused' }],
      warnings: [],
    })
  })

  it('retrying a failed target keeps prior successes and does not regress status', async () => {
    // Rec already has downloader-builtin succeeded, downloader-2 failed.
    mockDeps.getRecommendation.mockResolvedValue({
      id: 1,
      artist: { artistKey: 'mbid-1', musicbrainzId: 'mbid-1', name: 'Radiohead' },
      targetActions: {
        'downloader-builtin': { status: 'added', externalId: 42 },
        'downloader-2': { status: 'failed', error: 'connection refused' },
      },
    })
    mockDeps.getEnabledTargetsForUser.mockResolvedValue([
      {
        id: 'downloader-builtin',
        type: 'downloader',
        name: 'Downloader Primary',
        capabilities: ['addArtist'],
        addArtist: vi.fn().mockResolvedValue({ success: true, externalId: 42 }),
      },
      {
        id: 'downloader-2',
        type: 'downloader',
        name: 'Downloader Backup',
        capabilities: ['addArtist'],
        // Retry fails again.
        addArtist: vi.fn().mockResolvedValue({ success: false, error: 'still down' }),
      },
    ])

    const app = createTestApp()
    const res = await app.request('/api/v1/recommendations/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', targetId: 'downloader-2' }),
    })

    const body = await res.json()
    // downloader-builtin still counts, so the rec is not regressed to add_failed.
    expect(body.status).toBe('added')
    expect(mockDeps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'added',
      expect.objectContaining({
        targetActions: expect.objectContaining({
          'downloader-builtin': { status: 'added', externalId: 42 },
          'downloader-2': expect.objectContaining({ status: 'failed' }),
        }),
      }),
    )
    // Summary reflects only this attempt (the retried target).
    expect(body.targetSummary).toEqual({
      total: 1,
      succeeded: 0,
      failed: 1,
      failures: [{ id: 'downloader-2', name: 'Downloader Backup', error: 'still down' }],
      warnings: [],
    })
  })
})
