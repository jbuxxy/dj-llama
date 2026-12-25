// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import {
  createRequest,
  dismissAllRequests,
  dismissRequest,
  findOpenRequest,
  findRequestForAlbum,
  getRequestById,
  hasPlaylistRequest,
  listFailedOpenRequests,
  listPendingRequests,
  listRequestedItems,
  listRequestsForUser,
  listStrandedRequests,
  resolvePendingRequest,
  resolveRequest,
  toRequestHistoryEntries,
} from '@/db/queries/requests'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>
let admin: number
let member: number
let n = 0

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  await db.delete(schema.requests)
  const users = await db
    .insert(schema.users)
    .values([
      { username: `admin${n}`, passwordHash: 'x', isAdmin: true },
      { username: `member${n}`, passwordHash: 'x' },
    ])
    .returning({ id: schema.users.id })
  n++
  admin = users[0]!.id
  member = users[1]!.id
})

const album = (userId: number, over: Partial<Parameters<typeof createRequest>[1]> = {}) =>
  createRequest(db, {
    requestedByUserId: userId,
    kind: 'album',
    artistMbid: '',
    artistName: 'Radiohead',
    albumTitle: 'OK Computer',
    catalogAlbumId: 'apple:1',
    ...over,
  })

describe('listRequestedItems', () => {
  it('lists open and just-arrived requests, not closed ones or other users', async () => {
    const ask = async (id: string, status?: 'dispatched' | 'failed' | 'rejected') => {
      const r = await album(member, { catalogAlbumId: id })
      if (status) await resolveRequest(db, r.id, { status })
      return r
    }
    const confirm = (id: number, at: Date) =>
      db.update(schema.requests).set({ libraryConfirmedAt: at }).where(eq(schema.requests.id, id))
    await ask('apple:waiting')
    await ask('apple:sent', 'dispatched')
    await ask('apple:failed', 'failed')
    await ask('apple:rejected', 'rejected')
    const dismissed = await ask('apple:dismissed', 'dispatched')
    await dismissRequest(db, dismissed.id, member)
    const arrived = await ask('apple:arrived', 'dispatched')
    await confirm(arrived.id, new Date())
    const old = await ask('apple:old', 'dispatched')
    await confirm(old.id, new Date(Date.now() - 3 * 86_400_000))
    await album(admin, { catalogAlbumId: 'apple:theirs' })

    const items = await listRequestedItems(db, member)
    expect(Object.fromEntries(items.map((i) => [i.albumId, i.state]))).toEqual({
      'apple:waiting': 'pending',
      'apple:sent': 'dispatched',
      'apple:arrived': 'in_library',
    })
  })
})

describe('findOpenRequest', () => {
  it('matches the same album by catalog id, release group, or a song by name', async () => {
    const a = await album(member)
    await album(member, {
      catalogAlbumId: undefined,
      releaseGroupMbid: 'rg-1',
      albumTitle: 'Kid A',
    })
    const t = await createRequest(db, {
      requestedByUserId: member,
      kind: 'track',
      artistMbid: '',
      artistName: 'Blur',
      trackTitle: 'Song 2',
    })

    expect(
      (
        await findOpenRequest(db, member, {
          kind: 'album',
          artistMbid: '',
          catalogAlbumId: 'apple:1',
        })
      )?.id,
    ).toBe(a.id)
    expect(
      (
        await findOpenRequest(db, member, {
          kind: 'album',
          artistMbid: '',
          releaseGroupMbid: 'rg-1',
        })
      )?.albumTitle,
    ).toBe('Kid A')
    expect(
      (
        await findOpenRequest(db, member, {
          kind: 'track',
          artistMbid: '',
          artistName: 'BLUR',
          trackTitle: 'song 2',
        })
      )?.id,
    ).toBe(t.id)
    // Someone else's request doesn't count.
    expect(
      await findOpenRequest(db, admin, {
        kind: 'album',
        artistMbid: '',
        catalogAlbumId: 'apple:1',
      }),
    ).toBeNull()
  })

  it('matches artist requests by key, catalog id, or name', async () => {
    await createRequest(db, {
      requestedByUserId: member,
      kind: 'artist',
      artistMbid: 'key-1',
      artistName: 'Pulp',
    })
    await createRequest(db, {
      requestedByUserId: member,
      kind: 'artist',
      artistMbid: '',
      artistName: 'Suede',
      catalogArtistId: 'apple:9',
    })
    await createRequest(db, {
      requestedByUserId: member,
      kind: 'artist',
      artistMbid: '',
      artistName: 'Elastica',
    })
    const find = (m: Partial<Parameters<typeof findOpenRequest>[2]>) =>
      findOpenRequest(db, member, { kind: 'artist', artistMbid: '', ...m })
    expect((await find({ artistMbid: 'key-1' }))?.artistName).toBe('Pulp')
    expect((await find({ catalogArtistId: 'apple:9' }))?.artistName).toBe('Suede')
    expect((await find({ artistName: 'elastica' }))?.artistName).toBe('Elastica')
  })

  it('ignores closed, dismissed and already-arrived requests', async () => {
    const r = await album(member)
    await resolveRequest(db, r.id, { status: 'rejected' })
    const d = await album(member)
    await dismissRequest(db, d.id, member)
    const l = await album(member)
    await db
      .update(schema.requests)
      .set({ libraryConfirmedAt: new Date() })
      .where(eq(schema.requests.id, l.id))
    expect(
      await findOpenRequest(db, member, {
        kind: 'album',
        artistMbid: '',
        catalogAlbumId: 'apple:1',
      }),
    ).toBeNull()
  })
})

describe('request lookups', () => {
  it('finds playlist requests, rows by id, and any prior album attempt', async () => {
    const [pl] = await db
      .insert(schema.playlists)
      .values({
        userId: member,
        name: 'Mix',
        strategy: 'daily',
      } as typeof schema.playlists.$inferInsert)
      .returning()
    expect(await hasPlaylistRequest(db, pl!.id)).toBe(false)
    await createRequest(db, {
      requestedByUserId: member,
      kind: 'playlist',
      artistMbid: '',
      artistName: 'Mix',
      sourcePlaylistId: pl!.id,
    })
    expect(await hasPlaylistRequest(db, pl!.id)).toBe(true)

    const a = await album(member, { releaseGroupMbid: 'rg-2' })
    await resolveRequest(db, a.id, { status: 'failed' })
    expect((await findRequestForAlbum(db, member, 'rg-2'))?.status).toBe('failed')
    expect(await findRequestForAlbum(db, admin, 'rg-2')).toBeNull()
    expect((await getRequestById(db, a.id))?.id).toBe(a.id)
    expect(await getRequestById(db, 999_999)).toBeNull()
  })
})

describe('listRequestsForUser', () => {
  it('splits open from in-library, counts failures, and pages', async () => {
    const a = await album(member)
    const b = await album(member, { albumTitle: 'Kid A' })
    await resolveRequest(db, b.id, { status: 'failed' })
    const c = await album(member, { albumTitle: 'Amnesiac' })
    await db
      .update(schema.requests)
      .set({ libraryConfirmedAt: new Date() })
      .where(eq(schema.requests.id, c.id))

    const open = await listRequestsForUser(db, member, { libraryStatus: 'open' })
    expect(open.total).toBe(2)
    expect(open.failedCount).toBe(1)
    const arrived = await listRequestsForUser(db, member, { libraryStatus: 'in_library' })
    expect(arrived.items.map((r) => r.id)).toEqual([c.id])
    expect(arrived.failedCount).toBeUndefined()

    await dismissRequest(db, a.id, member)
    expect((await listRequestsForUser(db, member)).total).toBe(3)
    expect((await listRequestsForUser(db, member, { excludeDismissed: true })).total).toBe(2)
    expect((await listRequestsForUser(db, member, { limit: 1, offset: 1 })).items).toHaveLength(1)
  })

  it('lists failed open requests other than playlists', async () => {
    const a = await album(member)
    await resolveRequest(db, a.id, { status: 'failed' })
    const p = await createRequest(db, {
      requestedByUserId: member,
      kind: 'playlist',
      artistMbid: '',
      artistName: 'Mix',
    })
    await resolveRequest(db, p.id, { status: 'failed' })
    expect((await listFailedOpenRequests(db, member)).map((r) => r.id)).toEqual([a.id])
  })
})

describe('stranded requests', () => {
  it('lists album and song requests another engine never finished', async () => {
    const lidarr = await album(member)
    await resolveRequest(db, lidarr.id, {
      status: 'dispatched',
      targetActions: { lidarr: 'added' },
    })
    const ours = await album(member, { albumTitle: 'Kid A' })
    await resolveRequest(db, ours.id, {
      status: 'dispatched',
      targetActions: { 'downloader-builtin': 'added' },
    })
    const artist = await createRequest(db, {
      requestedByUserId: member,
      kind: 'artist',
      artistMbid: '',
      artistName: 'Pulp',
    })
    await resolveRequest(db, artist.id, {
      status: 'dispatched',
      targetActions: { lidarr: 'added' },
    })
    await album(member, { albumTitle: 'Pending' })

    expect((await listStrandedRequests(db)).map((r) => r.id)).toEqual([lidarr.id])
  })
})

describe('dismissing', () => {
  it("only dismisses the requester's own rows", async () => {
    const a = await album(member)
    expect(await dismissRequest(db, a.id, admin)).toBe(false)
    expect(await dismissRequest(db, a.id, member)).toBe(true)
  })

  it('clears every row on one tab at once', async () => {
    await album(member)
    const arrived = await album(member, { albumTitle: 'Kid A' })
    await db
      .update(schema.requests)
      .set({ libraryConfirmedAt: new Date() })
      .where(eq(schema.requests.id, arrived.id))
    expect(await dismissAllRequests(db, member, 'in_library')).toBe(1)
    expect(await dismissAllRequests(db, member, 'in_library')).toBe(0)
    expect(await dismissAllRequests(db, member, 'open')).toBe(1)
  })
})

describe('pending queue', () => {
  it("shows members' albums and every artist request, not an admin's in-flight album", async () => {
    const m = await album(member)
    await album(admin)
    const art = await createRequest(db, {
      requestedByUserId: admin,
      kind: 'artist',
      artistMbid: '',
      artistName: 'Pulp',
    })
    const rows = await listPendingRequests(db)
    expect(rows.map((r) => r.id).sort()).toEqual([m.id, art.id].sort())
    expect(rows.find((r) => r.id === m.id)?.requestedByUsername).toMatch(/^member/)
  })

  it("surfaces an admin's album stuck pending for over 10 minutes", async () => {
    const stuck = await album(admin)
    await db
      .update(schema.requests)
      .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(schema.requests.id, stuck.id))
    expect((await listPendingRequests(db)).map((r) => r.id)).toEqual([stuck.id])
  })

  it('resolves a pending request once; a second click does nothing', async () => {
    const r = await album(member)
    expect(
      await resolvePendingRequest(db, r.id, { status: 'rejected', decidedByUserId: admin }),
    ).toBe(true)
    expect(await resolvePendingRequest(db, r.id, { status: 'dispatched' })).toBe(false)
    const row = await getRequestById(db, r.id)
    expect(row).toMatchObject({ status: 'rejected', decidedByUserId: admin })
    expect(row?.decidedAt).toBeInstanceOf(Date)
  })
})

describe('toRequestHistoryEntries', () => {
  it('keeps only pending and dispatched requests as taste signal', async () => {
    const a = await album(member)
    const b = await album(member, { albumTitle: 'Kid A' })
    await resolveRequest(db, b.id, { status: 'rejected' })
    const rows = [a, (await getRequestById(db, b.id))!]
    expect(toRequestHistoryEntries(rows)).toEqual([
      { artistName: 'Radiohead', albumTitle: 'OK Computer', createdAt: a.createdAt },
    ])
  })
})
