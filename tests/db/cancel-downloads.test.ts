// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import {
  cancelArtistDownloads,
  cancelDownloadForRequest,
  otherArtistRequestOpen,
} from '@/db/queries/downloads'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>
let alice: number
let bob: number
let n = 0

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

async function user() {
  const [u] = await db
    .insert(schema.users)
    .values({ username: `c${Date.now()}${n++}`, passwordHash: 'x' })
    .returning({ id: schema.users.id })
  return u!.id
}

async function request(userId: number, kind: 'artist' | 'album', extra = {}) {
  const [r] = await db
    .insert(schema.requests)
    .values({
      requestedByUserId: userId,
      kind,
      artistMbid: '',
      artistName: 'Artist',
      status: 'dispatched',
      ...extra,
    })
    .returning({ id: schema.requests.id })
  return r!.id
}

async function download(requestId: number | null, title = 'Album') {
  const [d] = await db
    .insert(schema.downloads)
    .values({ kind: 'album', status: 'queued', artistName: 'Artist', title, requestId })
    .returning({ id: schema.downloads.id })
  return d!.id
}

const statusOf = async (id: number) =>
  (await db.select().from(schema.downloads).where(eq(schema.downloads.id, id)))[0]!.error

beforeEach(async () => {
  await db.delete(schema.downloads)
  await db.delete(schema.requests)
  alice = await user()
  bob = await user()
})

describe('cancelling one request never stops what someone else still wants', () => {
  it("an artist cancel stops only that request's downloads", async () => {
    const mine = await request(alice, 'artist')
    const theirs = await request(bob, 'album')
    const a = await download(mine, 'A')
    const b = await download(theirs, 'B')
    expect(await cancelArtistDownloads(db, { name: 'Artist', requestId: mine })).toBe(1)
    expect(await statusOf(a)).toBe('Cancelled')
    expect(await statusOf(b)).toBeNull()
  })

  it('keeps a download another open request found already queued and points at', async () => {
    const mine = await request(alice, 'artist')
    const shared = await download(mine)
    await request(bob, 'album', {
      targetActions: { 'downloader-builtin': { status: 'success', externalId: shared } },
    })
    expect(await cancelArtistDownloads(db, { name: 'Artist', requestId: mine })).toBe(0)
    expect(await cancelDownloadForRequest(db, shared, mine)).toBe(false)
    expect(await statusOf(shared)).toBeNull()
  })

  it('stops a shared download once the other request is dismissed', async () => {
    const mine = await request(alice, 'album')
    const shared = await download(mine)
    await request(bob, 'album', {
      dismissedAt: new Date(),
      targetActions: { 'downloader-builtin': { status: 'success', externalId: shared } },
    })
    expect(await cancelDownloadForRequest(db, shared, mine)).toBe(true)
    expect(await statusOf(shared)).toBe('Cancelled')
  })

  it("sees another user's open whole-artist request", async () => {
    const mine = await request(alice, 'artist')
    expect(await otherArtistRequestOpen(db, 'artist', mine)).toBe(false)
    await request(bob, 'artist')
    expect(await otherArtistRequestOpen(db, 'ARTIST', mine)).toBe(true)
  })
})
