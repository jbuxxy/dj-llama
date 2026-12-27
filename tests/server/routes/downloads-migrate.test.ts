// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import type { Database } from '@/db'
import {
  enqueueDownload,
  followArtist,
  getDownload,
  listFollows,
  updateDownload,
} from '@/db/queries/downloads'
import { getUserById } from '@/db/queries/users'
import * as schema from '@/db/schema'
import type { HonoEnv } from '@/server/types'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const findAlbum = vi.hoisted(() => vi.fn())
vi.mock('@/core/catalog/browse', async (orig) => ({
  ...(await orig<typeof import('@/core/catalog/browse')>()),
  findAlbum,
}))

const { downloadsRoutes } = await import('@/server/routes/downloads')
const { migrateRoutes } = await import('@/server/routes/migrate')

let db: Database
let close: () => Promise<void>
let admin: number
let member: number
let n = 0

const service = {
  sourceHealth: vi.fn(() => ({ deezer: { sidelined: false } })),
  plexFolder: vi.fn(async () => ({
    plexPath: '/data/music',
    sectionKeys: ['4'],
    source: 'detected',
  })),
  testSources: vi.fn(async () => ({ youtube: { success: true, message: 'ok' } })),
  downloader: { planMissingSong: vi.fn(async () => ({ outcome: 'queued', downloadId: 3 })) },
  isEnabled: async () => true,
  target: { id: 'downloader-builtin' },
  manual: {
    search: vi.fn(async () => ({ results: [{ id: 'r1', label: 'dz' }], errors: {} })),
    take: vi.fn((_id: number, resultId: string) =>
      resultId === '00000000-0000-4000-8000-000000000001'
        ? { source: 'deezer', tier: 'standard', label: 'dz', ref: { trackIds: [1] } }
        : null,
    ),
    fromLink: vi.fn(async (url: string) => {
      if (url.includes('youtu')) return { source: 'youtube', tier: 'standard', label: 'v', ref: {} }
      throw new Error('Paste a YouTube, YouTube Music or Deezer link')
    }),
  },
}

const apps = new Map<boolean, Hono<HonoEnv>>()
function app(withService = true) {
  const cached = apps.get(withService)
  if (cached) return cached
  const deps = {
    db,
    getUserById: (id: number) => getUserById(db, id),
    getSettings: async () => ({ preferences: {} }),
    getEnabledTargetsForUser: async () => [],
    downloaderService: withService ? service : undefined,
  }
  const a = new Hono<HonoEnv>()
  a.use('*', async (c, next) => {
    const as = c.req.header('x-as')
    if (as) c.set('userId', Number(as))
    return next()
  })
  a.route('/', downloadsRoutes(deps as never))
  a.route('/', migrateRoutes(deps as never))
  apps.set(withService, a)
  return a
}
const call = (
  as: number | null,
  method: string,
  path: string,
  body?: unknown,
  withService = true,
) =>
  app(withService).request(path, {
    method,
    headers: {
      ...(as ? { 'x-as': String(as) } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())
beforeEach(async () => {
  vi.clearAllMocks()
  apps.clear()
  for (const t of [
    schema.downloads,
    schema.requests,
    schema.followedArtists,
    schema.libraryAlbums,
    schema.libraryArtists,
  ]) {
    await db.delete(t)
  }
  const users = await db
    .insert(schema.users)
    .values([
      { username: `a${n}`, passwordHash: 'x', isAdmin: true },
      { username: `m${n}`, passwordHash: 'x' },
    ])
    .returning({ id: schema.users.id })
  n++
  admin = users[0]!.id
  member = users[1]!.id
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('downloads API', () => {
  it('lists downloads for admins only', async () => {
    await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Song 2' })
    expect((await call(member, 'GET', '/api/v1/downloads')).status).toBe(403)
    const rows = (await (
      await call(admin, 'GET', '/api/v1/downloads?status=queued,bogus')
    ).json()) as unknown[]
    expect(rows).toHaveLength(1)
  })

  it('shows activity scoped to the viewer, with source health for admins', async () => {
    await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Mine',
      requestedByUserId: member,
    })
    await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Theirs' })
    const mine = (await (await call(member, 'GET', '/api/v1/requests/activity')).json()) as {
      items: unknown[]
      counts: { progress: number }
      sourceHealth: object
    }
    expect(mine).toMatchObject({ counts: { progress: 1 }, sourceHealth: {} })
    const all = (await (
      await call(admin, 'GET', '/api/v1/requests/activity?bucket=progress')
    ).json()) as {
      counts: { progress: number }
      sourceHealth: object
    }
    expect(all.counts.progress).toBe(2)
    expect(all.sourceHealth).toHaveProperty('deezer')
    expect((await call(null, 'GET', '/api/v1/requests/activity')).status).toBe(401)
  })

  it('retries and cancels downloads the user may act on', async () => {
    const { row: mine } = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Mine',
      requestedByUserId: member,
    })
    const { row: theirs } = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Theirs',
    })
    await updateDownload(db, mine.id, {
      status: 'failed',
      attempts: 5,
      error: 'x',
      blocklist: ['a'],
    })

    expect((await call(member, 'POST', `/api/v1/downloads/${theirs.id}/retry`)).status).toBe(403)
    expect((await call(member, 'POST', `/api/v1/downloads/${mine.id}/retry`)).status).toBe(204)
    expect(await getDownload(db, mine.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      error: null,
      blocklist: null,
    })

    expect((await call(member, 'POST', `/api/v1/downloads/${mine.id}/cancel`)).status).toBe(204)
    expect((await getDownload(db, mine.id))?.error).toBe('Cancelled')
    expect((await call(admin, 'POST', '/api/v1/downloads/999999/retry')).status).toBe(404)
    expect((await call(admin, 'POST', '/api/v1/downloads/999999/cancel')).status).toBe(404)
  })

  it('manages follows', async () => {
    await followArtist(db, { name: 'Blur' }, admin, { newReleases: 'auto' })
    const [f] = await listFollows(db)
    expect((await call(member, 'GET', '/api/v1/follows')).status).toBe(403)
    expect(
      ((await (await call(admin, 'GET', '/api/v1/follows')).json()) as { follows: unknown[] })
        .follows,
    ).toHaveLength(1)
    expect(
      (await call(admin, 'PATCH', `/api/v1/follows/${f!.id}`, { newReleases: 'ask' })).status,
    ).toBe(204)
    expect(
      (await call(admin, 'PATCH', `/api/v1/follows/${f!.id}`, { newReleases: 'off' })).status,
    ).toBe(400)
    expect((await call(admin, 'DELETE', `/api/v1/follows/${f!.id}`)).status).toBe(204)
    expect((await call(admin, 'DELETE', `/api/v1/follows/${f!.id}`)).status).toBe(404)
    expect(
      (await call(admin, 'PATCH', `/api/v1/follows/${f!.id}`, { newReleases: 'auto' })).status,
    ).toBe(404)
  })

  it('reports sources and the Plex folder, and queues a song by hand', async () => {
    expect(
      await (await call(admin, 'GET', '/api/v1/downloads/sources/health')).json(),
    ).toHaveProperty('deezer')
    expect(
      await (await call(admin, 'GET', '/api/v1/downloads/plex-folder?fresh=1')).json(),
    ).toMatchObject({
      plexPath: '/data/music',
    })
    expect(service.plexFolder).toHaveBeenCalledWith(true)
    expect(
      await (await call(admin, 'GET', '/api/v1/downloads/sources/test')).json(),
    ).toHaveProperty('youtube')
    expect(
      await (
        await call(admin, 'POST', '/api/v1/downloads/queue', {
          artistName: 'Blur',
          title: 'Song 2',
        })
      ).json(),
    ).toEqual({ outcome: 'queued', downloadId: 3 })

    // Without the downloader service.
    expect(
      await (await call(admin, 'GET', '/api/v1/downloads/plex-folder', undefined, false)).json(),
    ).toMatchObject({
      source: 'none',
    })
    expect(
      await (await call(admin, 'GET', '/api/v1/downloads/sources/test', undefined, false)).json(),
    ).toEqual({})
    expect(
      (await call(admin, 'POST', '/api/v1/downloads/queue', { artistName: 'A', title: 'B' }, false))
        .status,
    ).toBe(503)
  })
})

describe('manual search API', () => {
  const PICK = '00000000-0000-4000-8000-000000000001'
  async function notFound() {
    const { row } = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Tender',
    })
    await updateDownload(db, row.id, { status: 'not_found', nextAttemptAt: new Date() })
    return row.id
  }

  it('is for admins only', async () => {
    const id = await notFound()
    const body = { artistName: 'Blur', title: 'Tender' }
    expect((await call(member, 'POST', `/api/v1/downloads/${id}/search`, body)).status).toBe(403)
    expect(
      (await call(member, 'POST', `/api/v1/downloads/${id}/pick`, { resultId: PICK })).status,
    ).toBe(403)
  })

  it('searches with what the admin typed, for that download', async () => {
    const id = await notFound()
    const res = await call(admin, 'POST', `/api/v1/downloads/${id}/search`, {
      artistName: ' Blur ',
      title: 'Tender (Single)',
    })
    expect(res.status).toBe(200)
    expect(service.manual.search).toHaveBeenCalledWith(id, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Tender (Single)',
      wantedTrack: 'Tender',
    })
  })

  it('queues the picked result as the next attempt', async () => {
    const id = await notFound()
    expect(
      (await call(admin, 'POST', `/api/v1/downloads/${id}/pick`, { resultId: PICK })).status,
    ).toBe(204)
    const row = await getDownload(db, id)
    expect(row).toMatchObject({ status: 'queued', nextAttemptAt: null, error: null })
    expect(row?.catalog).toMatchObject({ manualPick: { label: 'dz' } })

    const stale = '00000000-0000-4000-8000-000000000009'
    await updateDownload(db, id, { status: 'not_found' })
    expect(
      (await call(admin, 'POST', `/api/v1/downloads/${id}/pick`, { resultId: stale })).status,
    ).toBe(410)
    expect(
      (await call(admin, 'POST', `/api/v1/downloads/${id}/pick`, { resultId: 'nope' })).status,
    ).toBe(400)
  })

  it('takes a pasted link, and says why one is refused', async () => {
    const id = await notFound()
    const ok = await call(admin, 'POST', `/api/v1/downloads/${id}/link`, {
      url: 'https://youtu.be/dQw4w9WgXcQ',
    })
    expect(ok.status).toBe(204)
    expect((await getDownload(db, id))?.catalog).toHaveProperty('manualPick.viaLink', true)

    await updateDownload(db, id, { status: 'not_found' })
    const bad = await call(admin, 'POST', `/api/v1/downloads/${id}/link`, {
      url: 'https://example.com/song',
    })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { title?: string; detail?: string }).title ?? '').toMatch(
      /YouTube/,
    )
  })

  it("won't change a download that is running", async () => {
    const id = await notFound()
    await updateDownload(db, id, { status: 'downloading' })
    expect(
      (await call(admin, 'POST', `/api/v1/downloads/${id}/pick`, { resultId: PICK })).status,
    ).toBe(409)
  })
})

describe('Lidarr migration API', () => {
  const conn = { url: 'http://lidarr.local:8686/', apiKey: 'k' }
  let wanted: Array<{ title: string; artist: { artistName: string } }>
  let reachable: boolean

  beforeEach(() => {
    reachable = true
    wanted = [
      { title: 'Parklife', artist: { artistName: 'Blur' } },
      { title: 'Leisure', artist: { artistName: 'Blur' } },
      { title: 'Unlisted', artist: { artistName: 'Nobody' } },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        const u = String(url instanceof Request ? url.url : url)
        if (!reachable) throw new Error('ECONNREFUSED')
        if (u.includes('/system/status')) return new Response(JSON.stringify({ version: '2.0' }))
        if (u.includes('/wanted/missing')) return new Response(JSON.stringify({ records: wanted }))
        return new Response('', { status: 404 })
      }),
    )
  })

  async function own(artist: string, album: string) {
    await db.insert(schema.libraryArtists).values({
      source: 'filesystem',
      sourceArtistId: artist,
      name: artist,
      nameNormalized: normalizeArtistName(artist),
    })
    await db.insert(schema.libraryAlbums).values({
      source: 'filesystem',
      sourceAlbumId: album,
      sourceArtistId: artist,
      title: album,
      titleNormalized: normalizeAlbumTitle(album),
    })
  }

  it('previews what would be fetched, for admins only', async () => {
    await own('Blur', 'Leisure')
    expect((await call(member, 'POST', '/api/v1/migrate/lidarr/preview', conn)).status).toBe(403)
    const res = await call(admin, 'POST', '/api/v1/migrate/lidarr/preview', conn)
    expect(await res.json()).toMatchObject({ wanted: 3, owned: 1, alreadyRequested: 0, toFetch: 2 })

    reachable = false
    const down = await call(admin, 'POST', '/api/v1/migrate/lidarr/preview', conn)
    expect(down.status).toBe(502)
    expect(((await down.json()) as { title: string }).title).toMatch(/Couldn't reach Lidarr/)
    expect(
      (await call(admin, 'POST', '/api/v1/migrate/lidarr/preview', { url: 'nope', apiKey: 'k' }))
        .status,
    ).toBe(400)
  })

  it('imports in the background and reports how it went', async () => {
    findAlbum.mockImplementation(async (artist: string, title: string) =>
      artist === 'Nobody' ? null : { id: `apple:${title}`, title, artistName: artist },
    )
    const res = await call(admin, 'POST', '/api/v1/migrate/lidarr/import', { ...conn, limit: 10 })
    expect(res.status).toBe(202)
    await vi.waitFor(async () => {
      const status = (await (await call(admin, 'GET', '/api/v1/migrate/lidarr/status')).json()) as {
        running: boolean
        result?: { requested: number; notFound: number }
      }
      expect(status).toMatchObject({
        running: false,
        result: { requested: 3, uncatalogued: 1, notFound: 0 },
      })
    })
    const reqs = await db.select().from(schema.requests)
    expect(reqs.map((r) => r.albumTitle).sort()).toEqual(['Leisure', 'Parklife', 'Unlisted'])
    expect(reqs.every((r) => r.requestedByUserId === admin)).toBe(true)

    reachable = false
    expect((await call(admin, 'POST', '/api/v1/migrate/lidarr/import', conn)).status).toBe(502)
  })
})
