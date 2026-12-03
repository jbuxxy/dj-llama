// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { type AutoApproveDeps, autoApprove } from '@/core/pipeline/auto-approve'

function makeDeps(overrides: Partial<AutoApproveDeps> = {}): AutoApproveDeps {
  return {
    getRecommendationsByBatch: vi.fn().mockResolvedValue([
      {
        id: 1,
        score: 0.9,
        status: 'pending',
        artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'Artist A' },
      },
      {
        id: 2,
        score: 0.6,
        status: 'pending',
        artist: { musicbrainzId: 'mbid-2', catalogArtistId: null, name: 'Artist B' },
      },
      {
        id: 3,
        score: 0.4,
        status: 'pending',
        artist: { musicbrainzId: 'mbid-3', catalogArtistId: null, name: 'Artist C' },
      },
    ]),
    getEnabledTargets: vi.fn().mockResolvedValue([
      {
        id: 'downloader-builtin',
        name: 'Built-in Downloader',
        type: 'downloader',
        capabilities: ['addArtist'],
        addArtist: vi.fn().mockResolvedValue({
          success: true,
          targetType: 'downloader',
          targetId: 1,
          externalId: 99,
        }),
        testConnection: vi.fn(),
      },
    ]),
    updateRecommendationStatus: vi.fn(),
    ...overrides,
  }
}

describe('autoApprove()', () => {
  it('approves recommendations above threshold via targets', async () => {
    const deps = makeDeps()
    const result = await autoApprove(
      1,
      {
        threshold: 0.7,
        monitorOption: 'all',
      },
      deps,
    )

    expect(result.approved).toBe(1) // only score 0.9 is above 0.7
    const targets = await deps.getEnabledTargets()
    const target = targets[0]
    if (!target) throw new Error('expected at least one target')
    expect(target.addArtist).toHaveBeenCalledTimes(1)
    expect(target.addArtist).toHaveBeenCalledWith(
      { mbid: 'mbid-1', name: 'Artist A' },
      expect.objectContaining({ monitorOption: 'all' }),
    )
  })

  it('skips non-pending recommendations', async () => {
    const deps = makeDeps({
      getRecommendationsByBatch: vi
        .fn()
        .mockResolvedValue([
          {
            id: 1,
            score: 0.9,
            status: 'rejected',
            artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'A' },
          },
        ]),
    })
    const result = await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    expect(result.approved).toBe(0)
  })

  it('handles no targets gracefully', async () => {
    const deps = makeDeps({
      getEnabledTargets: vi.fn().mockResolvedValue([]),
    })
    const result = await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    // With no targets, marks as 'approved' (discovery-only mode)
    expect(result.approved).toBe(2)
    expect(deps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'approved',
      expect.objectContaining({ targetActions: {} }),
    )
  })

  it('continues on individual target failure', async () => {
    const failTarget = {
      id: 'downloader-builtin',
      name: 'Built-in Downloader',
      type: 'downloader' as const,
      capabilities: ['addArtist' as const],
      addArtist: vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          targetType: 'downloader',
          targetId: 1,
          externalId: 10,
        })
        .mockResolvedValueOnce({
          success: false,
          targetType: 'downloader',
          targetId: 1,
          error: 'Already exists',
        }),
      testConnection: vi.fn(),
    }
    const deps = makeDeps({
      getEnabledTargets: vi.fn().mockResolvedValue([failTarget]),
      getRecommendationsByBatch: vi.fn().mockResolvedValue([
        {
          id: 1,
          score: 0.9,
          status: 'pending',
          artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'A' },
        },
        {
          id: 2,
          score: 0.8,
          status: 'pending',
          artist: { musicbrainzId: 'mbid-2', catalogArtistId: null, name: 'B' },
        },
      ]),
    })
    const result = await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    expect(result.approved).toBe(1)
    expect(result.failed).toBe(1)
  })

  it('marks add_failed when the downloader target failed', async () => {
    const deps = makeDeps({
      getEnabledTargets: vi.fn().mockResolvedValue([
        {
          id: 'downloader-builtin',
          name: 'Built-in Downloader',
          type: 'downloader',
          capabilities: ['addArtist'],
          addArtist: vi.fn().mockResolvedValue({
            success: false,
            targetType: 'downloader',
            targetId: 1,
            error: 'connection refused',
          }),
          testConnection: vi.fn(),
        },
      ]),
      getRecommendationsByBatch: vi
        .fn()
        .mockResolvedValue([
          {
            id: 1,
            score: 0.9,
            status: 'pending',
            artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'A' },
          },
        ]),
    })
    const result = await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    expect(result.approved).toBe(0)
    expect(result.failed).toBe(1)
    expect(deps.updateRecommendationStatus).toHaveBeenCalledWith(
      1,
      'add_failed',
      expect.objectContaining({ dispatchError: 'connection refused' }),
    )
  })

  it('sets added only when the downloader actually succeeded', async () => {
    // Regression guard: final status follows the library target's outcome, so a
    // succeeding non-library target alongside a failing downloader must not
    // yield `added`.
    const deps = makeDeps({
      getEnabledTargets: vi.fn().mockResolvedValue([
        {
          id: 'downloader-builtin',
          name: 'Built-in Downloader',
          type: 'downloader',
          capabilities: ['addArtist'],
          addArtist: vi.fn().mockResolvedValue({
            success: false,
            targetType: 'downloader',
            targetId: 1,
            error: 'downloader down',
          }),
          testConnection: vi.fn(),
        },
        {
          id: 'emby-1',
          name: 'Emby',
          type: 'emby',
          capabilities: ['addArtist'],
          addArtist: vi.fn().mockResolvedValue({
            success: true,
            targetType: 'emby',
            targetId: 2,
            externalId: 'emby-artist-1',
          }),
          testConnection: vi.fn(),
        },
      ]),
      getRecommendationsByBatch: vi
        .fn()
        .mockResolvedValue([
          {
            id: 1,
            score: 0.9,
            status: 'pending',
            artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'A' },
          },
        ]),
    })
    await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    // The downloader is authoritative: if it failed, status must NOT be added
    // even when a secondary target succeeded. Caller treats this as a failure.
    const mock = deps.updateRecommendationStatus as ReturnType<typeof vi.fn>
    const firstCall = mock.mock.calls[0]
    if (!firstCall) throw new Error('expected updateRecommendationStatus to be called')
    const finalStatus = firstCall[1]
    expect(finalStatus).not.toBe('added')
    expect(finalStatus).toBe('add_failed')
  })

  it('uses approved status when no downloader target is configured', async () => {
    const deps = makeDeps({
      getEnabledTargets: vi.fn().mockResolvedValue([
        {
          id: 'emby-1',
          name: 'Emby',
          type: 'emby',
          capabilities: ['addArtist'],
          addArtist: vi.fn().mockResolvedValue({
            success: true,
            targetType: 'emby',
            targetId: 2,
            externalId: 'emby-artist-1',
          }),
          testConnection: vi.fn(),
        },
      ]),
      getRecommendationsByBatch: vi
        .fn()
        .mockResolvedValue([
          {
            id: 1,
            score: 0.9,
            status: 'pending',
            artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'A' },
          },
        ]),
    })
    const result = await autoApprove(
      1,
      {
        threshold: 0.5,
        monitorOption: 'all',
      },
      deps,
    )
    expect(result.approved).toBe(1)
    expect(deps.updateRecommendationStatus).toHaveBeenCalledWith(1, 'approved', expect.any(Object))
  })

  describe("'recommended' monitor mode", () => {
    const config = {
      threshold: 0.7,
      monitorOption: 'recommended' as const,
    }
    const albumResult = { success: true, targetType: 'downloader', targetId: 1, externalId: 555 }

    function makeAlbumTarget() {
      return {
        id: 'downloader-builtin',
        name: 'Built-in Downloader',
        type: 'downloader' as const,
        capabilities: ['addArtist', 'addAlbum'] as const,
        addArtist: vi.fn().mockResolvedValue({ ...albumResult, externalId: 99 }),
        addAlbum: vi.fn().mockResolvedValue(albumResult),
        testConnection: vi.fn(),
      }
    }

    it('adds only the recommended album when the rec has one', async () => {
      const target = makeAlbumTarget()
      const deps = makeDeps({
        getRecommendationsByBatch: vi.fn().mockResolvedValue([
          {
            id: 1,
            score: 0.9,
            status: 'pending',
            artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'Artist A' },
            recommendedReleaseGroupId: 'rg-1',
          },
        ]),
        getEnabledTargets: vi.fn().mockResolvedValue([target]),
      })

      const result = await autoApprove(1, config, deps)

      expect(result.approved).toBe(1)
      expect(target.addArtist).not.toHaveBeenCalled()
      expect(target.addAlbum).toHaveBeenCalledWith(
        { artistMbid: 'mbid-1', artistName: 'Artist A', releaseGroupMbid: 'rg-1' },
        expect.objectContaining({ monitorOption: 'none', recommendationId: 1 }),
      )
      expect(deps.updateRecommendationStatus).toHaveBeenCalledWith(1, 'added', expect.any(Object))
    })

    it('falls back to an unmonitored artist add when the rec has no album', async () => {
      const target = makeAlbumTarget()
      const deps = makeDeps({
        getRecommendationsByBatch: vi
          .fn()
          .mockResolvedValue([
            {
              id: 1,
              score: 0.9,
              status: 'pending',
              artist: { musicbrainzId: 'mbid-1', catalogArtistId: null, name: 'Artist A' },
            },
          ]),
        getEnabledTargets: vi.fn().mockResolvedValue([target]),
      })

      await autoApprove(1, config, deps)

      expect(target.addAlbum).not.toHaveBeenCalled()
      expect(target.addArtist).toHaveBeenCalledWith(
        { mbid: 'mbid-1', name: 'Artist A' },
        expect.objectContaining({ monitorOption: 'none' }),
      )
    })
  })
})
