// @vitest-environment node
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import { findOwnedTrack, upsertLibraryTrack } from '@/db/queries/downloads'
import { recentAdditions } from '@/db/queries/library-browse'
import {
  dropEmptyAlbums,
  forgetMissing,
  isUnmonitored,
  keepUnmonitored,
  listTracksByIds,
  monitorAgain,
  monitorAlbumAgain,
} from '@/db/queries/unmonitored'
import * as schema from '@/db/schema'
import { librarySongsRoutes } from '@/server/routes/library-songs'
import type { HonoEnv } from '@/server/types'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 })

let db: Database
let close: () => Promise<void>
let app: Hono<HonoEnv>
const remove = vi.fn(async (ids: number[]) => ({ removed: ids.length, failed: [] }))
const planSongAgain = vi.fn(async (_song: { title: string }) => ({ outcome: 'queued' }))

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
    librarySongsRoutes({
      db,
      getUserById: async (id: number) => ({ id, isAdmin: id === 1 }),
      duplicates: { remove },
      downloaderService: { isEnabled: async () => true, downloader: { planSongAgain } },
    } as never),
  )
})
afterAll(async () => close())
beforeEach(async () => {
  vi.clearAllMocks()
  await db.delete(schema.libraryTracks)
  await db.delete(schema.unmonitoredSongs)
  await db.delete(schema.downloads)
})

const call = (as: number, path: string, ids?: number[]) =>
  app.request(`/api/v1/library/${path}`, {
    method: ids ? 'POST' : 'GET',
    headers: { 'x-as': String(as), 'content-type': 'application/json' },
    body: ids ? JSON.stringify({ ids }) : undefined,
  })
async function own(title: string, albumTitle: string, missing = false) {
  const path = `/m/${albumTitle}/${title}.mp3`
  const song = {
    path,
    title,
    albumTitle,
    artistName: 'Blur',
    albumArtist: 'Blur',
    matchKey: `blur::${title.toLowerCase()}`,
    durationMs: 100_000,
  }
  await upsertLibraryTrack(db, song)
  if (missing) await db.update(schema.libraryTracks).set({ missingSince: new Date() })
  const [row] = (await db.select().from(schema.libraryTracks)).filter((r) => r.path === path)
  return row as typeof schema.libraryTracks.$inferSelect
}
const key = (title: string) => ({ matchKey: `blur::${title}`, durationMs: 101_000 })

describe('library song routes', () => {
  it('are for admins only', async () => {
    for (const p of ['songs?artist=Blur', 'missing', 'unmonitored']) {
      expect((await call(2, p)).status).toBe(403)
    }
    for (const p of ['songs/delete', 'missing/download', 'unmonitored/download']) {
      expect((await call(2, p, [1])).status).toBe(403)
    }
    expect(remove).not.toHaveBeenCalled()
  })

  it("list an artist's songs, or one album's, and delete by id", async () => {
    const a = await own('Tender', '13')
    await own('Beetlebum', 'Blur')
    const all = await (await call(1, 'songs?artist=blur')).json()
    expect(all.items).toHaveLength(2)
    const one = await (await call(1, 'songs?artist=Blur&album=13')).json()
    expect(one.items).toMatchObject([{ id: a.id, title: 'Tender', missing: false }])
    expect(await (await call(1, 'songs/delete', [a.id])).json()).toEqual({ removed: 1, failed: [] })
  })

  it('download missing and deleted songs again', async () => {
    const gone = await own('Tender', '13', true)
    const here = await own('Coffee', '13')
    await keepUnmonitored(db, [{ ...here, path: '/m/x.mp3', matchKey: 'blur::x' }], 'deleted')
    expect((await (await call(1, 'missing')).json()).items).toMatchObject([{ id: gone.id }])
    // A song that's here isn't fetched again.
    const res = await call(1, 'missing/download', [gone.id, here.id])
    expect(await res.json()).toEqual({ queued: 1 })
    const { items } = await (await call(1, 'unmonitored')).json()
    expect(items).toHaveLength(1)
    await call(1, 'unmonitored/download', [items[0].id])
    expect(planSongAgain).toHaveBeenCalledTimes(2)
  })
})

describe('deleted songs', () => {
  it('are unwanted anywhere, or only on their album when an album is asked for', async () => {
    const row = await own('Tender', '13')
    await db.delete(schema.libraryTracks)
    await keepUnmonitored(db, [row], 'deleted')
    expect(await isUnmonitored(db, key('tender'))).toBe(true)
    expect(await isUnmonitored(db, { ...key('tender'), onAlbum: '13' })).toBe(true)
    expect(await isUnmonitored(db, { ...key('tender'), onAlbum: 'Best Of' })).toBe(false)
    // A different recording is a different song.
    expect(await isUnmonitored(db, { ...key('tender'), durationMs: 200_000 })).toBe(false)
    await monitorAgain(db, key('tender'))
    expect(await isUnmonitored(db, key('tender'))).toBe(false)

    await keepUnmonitored(db, [row], 'deleted')
    await monitorAlbumAgain(db, 'Blur', '13')
    expect(await isUnmonitored(db, key('tender'))).toBe(false)
  })

  it('are not remembered while another file of the album has the song', async () => {
    const row = await own('Tender', '13')
    await keepUnmonitored(db, [{ ...row, path: '/m/13/Tender.flac' }], 'plex')
    expect(await db.select().from(schema.unmonitoredSongs)).toEqual([])
  })

  it('missing ones count as owned, except to someone asking', async () => {
    const row = await own('Tender', '13', true)
    expect((await findOwnedTrack(db, key('tender')))?.id).toBe(row.id)
    expect(await findOwnedTrack(db, { ...key('tender'), presentOnly: true })).toBeNull()
    // Asking for it leaves it be; only Download again gives up on the old file.
    await monitorAgain(db, key('tender'))
    expect(await listTracksByIds(db, [row.id])).toHaveLength(1)
    await forgetMissing(db, key('tender'))
    expect(await listTracksByIds(db, [row.id])).toEqual([])
  })

  it('leave Recently Added, and their album stops counting as owned', async () => {
    const row = await own('Tender', '13')
    await db.insert(schema.downloads).values({
      kind: 'track',
      artistName: 'Blur',
      title: 'Tender',
      albumTitle: '13',
      status: 'imported',
      files: [row.path],
      completedAt: new Date(),
    })
    await db
      .insert(schema.libraryArtists)
      .values({ source: 'filesystem', sourceArtistId: 'b', name: 'Blur', nameNormalized: 'blur' })
    await db.insert(schema.libraryAlbums).values({
      source: 'filesystem',
      sourceArtistId: 'b',
      sourceAlbumId: 'b::13',
      title: '13',
      titleNormalized: '13',
    })
    const viewer = { userId: 1, isAdmin: true }
    expect(await recentAdditions(db, viewer, 5)).toHaveLength(1)
    await dropEmptyAlbums(db, [row])
    expect(await db.select().from(schema.libraryAlbums)).toHaveLength(1)

    await db.delete(schema.libraryTracks)
    await keepUnmonitored(db, [row], 'deleted')
    await dropEmptyAlbums(db, [row])
    expect(await recentAdditions(db, viewer, 5)).toEqual([])
    expect(await db.select().from(schema.libraryAlbums)).toEqual([])
  })
})
