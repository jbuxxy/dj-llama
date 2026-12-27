// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import { enqueueDownload, getDownload, upsertLibraryTrack } from '@/db/queries/downloads'
import * as schema from '@/db/schema'
import { libraryIncompleteRoutes } from '@/server/routes/library-incomplete'
import type { HonoEnv } from '@/server/types'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>
let app: Hono<HonoEnv>
let enabled = true
const planCatalogAlbum = vi.fn()
const planAlbumByTitle = vi.fn(async () => ({ outcome: 'queued' }))

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
  app = new Hono<HonoEnv>()
  app.use('*', async (c, next) => {
    c.set('userId', Number(c.req.header('x-as')))
    return next()
  })
  app.route(
    '/',
    libraryIncompleteRoutes({
      db,
      getUserById: async (id: number) => ({ id, isAdmin: id === 1 }),
      getSettings: async () => ({ musicRootPath: '/m' }),
      downloaderService: {
        isEnabled: async () => enabled,
        downloader: { planCatalogAlbum, planAlbumByTitle },
      },
    } as never),
  )
})
afterAll(async () => close())
beforeEach(async () => {
  enabled = true
  vi.clearAllMocks()
  await db.delete(schema.downloads)
  await db.delete(schema.libraryTracks)
})

const call = (as: number, path = '', key?: string) =>
  app.request(`/api/v1/library/incomplete${path}`, {
    method: key ? 'POST' : 'GET',
    headers: { 'x-as': String(as), 'content-type': 'application/json' },
    body: key ? JSON.stringify({ key }) : undefined,
  })
const own = (path: string, title: string, trackNumber: number, albumTitle: string) =>
  upsertLibraryTrack(db, {
    path,
    title,
    trackNumber,
    albumTitle,
    artistName: 'Blur',
    matchKey: `blur::${title.toLowerCase()}`,
  } as never)

describe('library incomplete routes', () => {
  it('are for admins only', async () => {
    expect((await call(2)).status).toBe(403)
    expect((await call(2, '/fetch', 'f:x')).status).toBe(403)
  })

  it('brings back an album that gave up for a single, as a whole album', async () => {
    await own('/m/Blur/Parklife/01.mp3', 'Girls', 1, 'Parklife')
    const { row } = await enqueueDownload(db, {
      kind: 'album',
      artistName: 'Blur',
      title: 'Parklife',
      wantedTrackTitle: 'Girls',
      catalog: {
        album: { id: '1', provider: 'apple', title: 'Parklife', artistName: 'Blur' },
        albumTracks: [{ title: 'Girls' }, { title: 'Badhead' }],
        song: { artistName: 'Blur', title: 'Girls' },
      },
    })
    await db.update(schema.downloads).set({ status: 'not_found' })
    const list = (await (await call(1)).json()) as { items: Array<Record<string, unknown>> }
    expect(list.items).toMatchObject([
      { key: `d:${row.id}`, have: 1, total: 2, downloading: false },
    ])

    planCatalogAlbum.mockResolvedValue({ outcome: 'already-queued', downloadId: row.id })
    expect((await call(1, '/fetch', `d:${row.id}`)).status).toBe(200)
    const after = await getDownload(db, row.id)
    expect(after).toMatchObject({ status: 'queued', wantedTrackTitle: null })
    expect(after!.catalog).not.toHaveProperty('song')
    const again = (await (await call(1)).json()) as { items: Array<Record<string, unknown>> }
    expect(again.items[0]?.downloading).toBe(true)
  })

  it('looks an album up by name when only its numbers show a gap', async () => {
    await own('/m/Blur/13/01.mp3', 'Tender', 1, '13')
    await own('/m/Blur/13/03.mp3', 'Coffee & TV', 3, '13')
    expect((await call(1, '/fetch', 'f:/m/Blur/13')).status).toBe(200)
    expect(planAlbumByTitle).toHaveBeenCalledWith({
      artistName: 'Blur',
      title: '13',
      requestedByUserId: 1,
    })
    expect((await call(1, '/fetch', 'f:/m/nope')).status).toBe(404)
    enabled = false
    expect((await call(1, '/fetch', 'f:/m/Blur/13')).status).toBe(409)
  })
})
