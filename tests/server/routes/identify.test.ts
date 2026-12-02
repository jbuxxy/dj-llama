// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSession } from '@/core/sessions'
import type { AppDependencies } from '@/server'
import { createApp } from '@/server'

vi.mock('@/core/clients/shazam', () => ({
  recognizeSong: vi.fn(),
}))

vi.mock('@/server/routes/requests', async () => {
  const actual = await vi.importActual<typeof import('@/server/routes/requests')>(
    '@/server/routes/requests',
  )
  return {
    ...actual,
    findOwnedAlbumsByName: vi.fn(async () => new Set<string>()),
  }
})

import { recognizeSong } from '@/core/clients/shazam'
import { findOwnedAlbumsByName } from '@/server/routes/requests'

const mockRecognizeSong = vi.mocked(recognizeSong)
const mockOwned = vi.mocked(findOwnedAlbumsByName)

/** A downloader service whose catalog resolves songs to this original album. */
function catalogWith(originalAlbum: Record<string, unknown> | null) {
  const resolveRecording = vi.fn(async () => (originalAlbum ? { originalAlbum } : null))
  return { svc: { interactiveCatalog: { resolveRecording } } as never, resolveRecording }
}

const TOKEN = 'identify-test-token'

function makeDeps(overrides: Partial<AppDependencies> = {}): AppDependencies {
  return {
    db: {} as never,
    getUserCount: vi.fn(async () => 1),
    getUserById: vi.fn(async () => ({ id: 1, isAdmin: false, hasMusicAccess: true })),
    isSetupComplete: async () => true,
    getSettings: vi.fn(async () => ({}) as never),
    ...overrides,
  } as unknown as AppDependencies
}

// Shazam's own client needs no API key (see core/clients/shazam.ts) --
// unlike AudD, there is no "not configured" state for the route to gate on.
// The server receives an already-WAV-encoded clip (song-identify-dialog.tsx
// converts client-side before upload); the byte content doesn't matter here
// since recognizeSong is mocked, only the route's own size checks run for
// real.
function audioForm(bytes = 10) {
  const form = new FormData()
  form.set('file', new File([new Uint8Array(bytes)], 'clip.wav', { type: 'audio/wav' }))
  return form
}

async function post(app: ReturnType<typeof createApp>, form: FormData | null, withAuth = true) {
  return app.request('/api/v1/identify', {
    method: 'POST',
    headers: withAuth ? { Authorization: `Bearer ${TOKEN}` } : {},
    body: form ?? undefined,
  })
}

describe('POST /api/v1/identify', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await createSession(101, TOKEN)
  })

  it('requires authentication', async () => {
    const app = createApp(makeDeps())
    const res = await post(app, audioForm(), false)
    expect(res.status).toBe(401)
    expect(mockRecognizeSong).not.toHaveBeenCalled()
  })

  it('rejects a non-multipart request', async () => {
    const app = createApp(makeDeps())
    const res = await app.request('/api/v1/identify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(400)
  })

  it('rejects a request with no file field', async () => {
    const app = createApp(makeDeps())
    const res = await post(app, new FormData())
    expect(res.status).toBe(400)
  })

  it('rejects an empty audio file', async () => {
    const app = createApp(makeDeps())
    const res = await post(app, audioForm(0))
    expect(res.status).toBe(400)
  })

  it('rejects an oversized audio file', async () => {
    const app = createApp(makeDeps())
    const res = await post(app, audioForm(15 * 1024 * 1024 + 1))
    expect(res.status).toBe(400)
  })

  it('returns matched:false when Shazam finds no match', async () => {
    mockRecognizeSong.mockResolvedValue(null)
    const app = createApp(makeDeps())

    const res = await post(app, audioForm())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ matched: false })
  })

  it('returns matched:false when Shazam lookup throws', async () => {
    mockRecognizeSong.mockRejectedValue(new Error('network down'))
    const app = createApp(makeDeps())

    const res = await post(app, audioForm())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ matched: false })
  })

  it('returns resolved:false when no catalog knows the song', async () => {
    mockRecognizeSong.mockResolvedValue({ artist: 'Nobody', title: 'Nothing', isrc: undefined })
    const { svc } = catalogWith(null)
    const app = createApp(makeDeps({ downloaderService: svc }))
    const res = await post(app, audioForm())
    expect(await res.json()).toEqual({
      matched: true,
      resolved: false,
      artist: 'Nobody',
      title: 'Nothing',
    })
  })

  it('resolves the album the song first appeared on, from the catalog', async () => {
    mockRecognizeSong.mockResolvedValue({
      artist: 'Katrina and the Waves',
      title: 'Walking on Sunshine',
      isrc: 'GBAYE8500001',
    })
    const { svc, resolveRecording } = catalogWith({
      provider: 'apple',
      id: '724739256',
      title: 'Katrina and the Waves',
      artistName: 'Katrina and the Waves',
      releaseDate: '1985-01-01',
      coverUrl: 'https://example.test/cover.jpg',
    })
    mockOwned.mockResolvedValue(new Set(['apple:724739256']))
    const app = createApp(makeDeps({ downloaderService: svc }))
    const res = await post(app, audioForm())
    expect(resolveRecording).toHaveBeenCalledWith({
      artistName: 'Katrina and the Waves',
      title: 'Walking on Sunshine',
    })
    expect(await res.json()).toMatchObject({
      matched: true,
      resolved: true,
      albumId: 'apple:724739256',
      albumTitle: 'Katrina and the Waves',
      coverUrl: 'https://example.test/cover.jpg',
      alreadyOwned: true,
    })
  })
})
