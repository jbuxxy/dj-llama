// @vitest-environment node

import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { AppDependencies } from '@/server'
import { createApp } from '@/server'

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => ({ address: '93.184.216.34', family: 4 })),
}))

vi.mock('@/core/sessions', async () => {
  const actual = await vi.importActual<typeof import('@/core/sessions')>('@/core/sessions')
  return {
    ...actual,
    getSession: vi.fn(async (token: string) =>
      token === 'test-session-token' ? { userId: 42, token } : null,
    ),
  }
})

const { updateUserConnectionsMock } = vi.hoisted(() => ({
  updateUserConnectionsMock: vi.fn(async () => {}),
}))
vi.mock('@/db/queries/users', async () => {
  const actual = await vi.importActual<typeof import('@/db/queries/users')>('@/db/queries/users')
  return {
    ...actual,
    updateUserConnections: updateUserConnectionsMock,
  }
})

function makeMockOrchestrator() {
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    isRunning: false,
    run: vi.fn(async () => ({ batchId: 1 })),
  })
}

function makeDeps(overrides: Partial<AppDependencies> = {}): AppDependencies {
  return {
    db: { execute: vi.fn(async () => []) } as unknown as AppDependencies['db'],
    storeDb: {} as unknown as AppDependencies['storeDb'],
    orchestrator: makeMockOrchestrator() as unknown as AppDependencies['orchestrator'],
    scheduler: {} as AppDependencies['scheduler'],
    providerRegistry: {} as unknown as AppDependencies['providerRegistry'],
    isSetupComplete: vi.fn(async () => false),
    getSettings: vi.fn(async () => null),
    updateSettings: vi.fn(async () => {}),
    completeSetup: vi.fn(async () => ({ id: 1, setupComplete: true })),
    getLastBatch: vi.fn(async () => null),
    listRecommendations: vi.fn(async () => ({ items: [], total: 0 })),
    getRecommendation: vi.fn(async () => null),
    updateRecommendationStatus: vi.fn(async () => {}),
    rejectRecommendation: vi.fn(async () => 1),
    listArtistBlocks: vi.fn(async () => ({ items: [], nextCursor: null })),
    removeArtistBlock: vi.fn(async () => true),
    addArtistBlock: vi.fn(async () => {}),
    listAlbumBlocks: vi.fn(async () => []),
    removeAlbumBlock: vi.fn(async () => {}),
    bulkUpdateStatus: vi.fn(async () => {}),
    bulkDelete: vi.fn(async () => 0),
    filterOwnedIds: vi.fn(async (ids: number[]) => ids),
    listBatches: vi.fn(async () => []),
    getBatch: vi.fn(async () => null),
    getArtistById: vi.fn(async () => null),
    restartScheduler: vi.fn(),
    restartPlaylistScheduler: vi.fn(),
    createUser: vi.fn(async () => ({
      id: 1,
      username: 'test',
      isAdmin: false,
      preferences: null,
      email: null,
      authProvider: 'local',
      listenbrainzUsername: null,
      listenbrainzToken: null,
      lastfmUsername: null,
      lastfmApiKey: null,
      plexUrl: null,
      plexToken: null,
      plexSectionId: null,
      isOwner: false,
      hasMusicAccess: true,
      autoApproveRequests: false,
      plexAccessRevokedAt: null,
      plexAccountId: null,
      tasteProfileCache: null,
      tasteProfileCachedAt: null,
      createdAt: new Date(),
    })),
    getUserByUsername: vi.fn(async () => null),
    getUserById: vi.fn(async (id: number) =>
      id === 42
        ? ({ id: 42, isAdmin: true, hasMusicAccess: true, plexAccessRevokedAt: null } as never)
        : null,
    ),
    getUserCount: vi.fn(async () => 0),
    genreService: {} as unknown as AppDependencies['genreService'],
    libraryHealth: {} as unknown as AppDependencies['libraryHealth'],
    librarySync: {} as unknown as AppDependencies['librarySync'],
    librarySyncStore: {} as unknown as AppDependencies['librarySyncStore'],
    getEnabledTargetsForUser: vi.fn().mockResolvedValue([]),
    updateUser: vi.fn(async () => {}),
    listUsers: vi.fn(async () => []),
    deleteUser: vi.fn(async () => {}),
    getFeedbackHistory: vi.fn(async () => new Map()),
    dashboardQueries: {
      getTasteProfile: vi.fn(async () => ({ genres: [] })),
      getLatestGenreCoverage: vi.fn(async () => null),
      getRecentActivity: vi.fn(async () => []),
    },
    jobRecorder: {
      start: vi.fn().mockResolvedValue(1),
      complete: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn().mockResolvedValue(undefined),
      markStuck: vi.fn().mockResolvedValue(0),
      markInterrupted: vi.fn().mockResolvedValue(0),
    },
    jobQueries: {
      listJobs: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      getJobById: vi.fn().mockResolvedValue(null),
      getJobHealth: vi.fn().mockResolvedValue({
        discovery: {
          status: 'ok',
          running: false,
          lastSuccessAt: null,
          lastProblem: null,
          nextRunAt: null,
        },
        playlists: {
          status: 'ok',
          running: false,
          lastSuccessAt: null,
          lastProblem: null,
          recentRuns: 0,
          recentFailures: 0,
        },
        librarySync: { status: 'ok', running: false, lastSuccessAt: null, lastProblem: null },
        sources: [],
      }),
    },
    ...overrides,
  }
}

describe('GET /api/v1/setup/status', () => {
  it('returns setupComplete: false when setup is not done', async () => {
    const app = createApp(makeDeps())
    const res = await app.request('/api/v1/setup/status')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.setupComplete).toBe(false)
  })

  it('returns setupComplete: true after setup is complete', async () => {
    const app = createApp(makeDeps({ isSetupComplete: async () => true }))
    const res = await app.request('/api/v1/setup/status')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.setupComplete).toBe(true)
  })
})

const adminHeaders = {
  'Content-Type': 'application/json',
  Authorization: 'Bearer test-session-token',
}

describe('POST /api/v1/setup/complete', () => {
  const validBody = {
    lidarrUrl: 'http://lidarr:8686',
    lidarrApiKey: 'abc123',
    aiProvider: 'ollama',
    aiModel: 'llama3',
  }

  it('requires a signed-in session', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(makeDeps({ completeSetup }))
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validBody),
    })
    expect(res.status).toBe(401)
    expect(completeSetup).not.toHaveBeenCalled()
  })

  it('rejects a non-admin session', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(
      makeDeps({
        completeSetup,
        getUserById: vi.fn(async () => ({
          id: 42,
          isAdmin: false,
          hasMusicAccess: true,
          plexAccessRevokedAt: null,
        })) as never,
      }),
    )
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(validBody),
    })
    expect(res.status).toBe(403)
    expect(completeSetup).not.toHaveBeenCalled()
  })

  it('rejects a cloud-metadata AI base URL', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(makeDeps({ completeSetup }))
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ...validBody, aiBaseUrl: 'http://169.254.169.254/latest' }),
    })
    expect(res.status).toBe(400)
    expect(completeSetup).not.toHaveBeenCalled()
  })

  it('accepts valid config and returns 204', async () => {
    const app = createApp(makeDeps())
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(validBody),
    })
    expect(res.status).toBe(204)
  })

  it('calls completeSetup with the config', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(makeDeps({ completeSetup }))
    await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(validBody),
    })
    expect(completeSetup).toHaveBeenCalledTimes(1)
  })

  it('rejects missing lidarrUrl with 400', async () => {
    const app = createApp(makeDeps())
    const { lidarrUrl: _, ...body } = validBody
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(400)
  })

  it('rejects missing lidarrApiKey with 400', async () => {
    const app = createApp(makeDeps())
    const { lidarrApiKey: _, ...body } = validBody
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(400)
  })

  it('rejects missing aiProvider with 400', async () => {
    const app = createApp(makeDeps())
    const { aiProvider: _, ...body } = validBody
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(400)
  })

  it('rejects missing aiModel with 400', async () => {
    const app = createApp(makeDeps())
    const { aiModel: _, ...body } = validBody
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(400)
  })

  it('accepts setup with only the required Lidarr and AI fields', async () => {
    const app = createApp(makeDeps())
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(validBody),
    })
    expect(res.status).toBe(204)
  })

  it('strips legacy listening-source fields before persisting setup', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(makeDeps({ completeSetup }))
    const body = {
      ...validBody,
      listenbrainzUsername: 'legacy-lb',
      listenbrainzToken: 'legacy-token',
      lastfmUsername: 'legacy-lastfm',
      lastfmApiKey: 'legacy-key',
    }
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(204)
    expect(completeSetup).toHaveBeenCalledWith({
      lidarrUrl: 'http://lidarr:8686',
      lidarrApiKey: 'abc123',
      aiProvider: 'ollama',
      aiModel: 'llama3',
      lidarrEnabled: true,
      downloaderEnabled: false,
    })
  })

  it('sets up the built-in downloader without any Lidarr details', async () => {
    const completeSetup = vi.fn(async () => ({ id: 1, setupComplete: true }))
    const app = createApp(makeDeps({ completeSetup }))
    const res = await app.request('/api/v1/setup/complete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ downloadEngine: 'builtin' }),
    })
    expect(res.status).toBe(204)
    expect(completeSetup).toHaveBeenCalledWith({ lidarrEnabled: false, downloaderEnabled: true })
  })
})
