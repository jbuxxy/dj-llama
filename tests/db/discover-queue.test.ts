// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { freeDiscoverSlots, refillDiscover } from '@/core/recommendations/discover-queue'
import type { Database } from '@/db'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const DAY = 24 * 60 * 60 * 1000
const prefs = { maxPendingRecommendations: 3, pendingExpiryDays: 30 }

let db: Database
let close: () => Promise<void>
let userId: number
let batchId: number
let n = 0

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  await db.delete(schema.recommendations)
  const [user] = await db
    .insert(schema.users)
    .values({ username: `u${Date.now()}${n++}`, passwordHash: 'x' })
    .returning({ id: schema.users.id })
  userId = user!.id
  const [batch] = await db
    .insert(schema.recommendationBatches)
    .values({ status: 'completed' })
    .returning({ id: schema.recommendationBatches.id })
  batchId = batch!.id
})

async function pick(opts: {
  status: string
  ageDays: number
  score: number
  rg: string
  /** For expired picks: how long ago they expired. */
  expiredDaysAgo?: number
}) {
  const [artist] = await db
    .insert(schema.artists)
    .values({ artistKey: crypto.randomUUID(), name: `Artist ${opts.rg}` })
    .returning({ id: schema.artists.id })
  const [rec] = await db
    .insert(schema.recommendations)
    .values({
      userId,
      artistId: artist!.id,
      batchId,
      score: opts.score,
      status: opts.status,
      kind: 'album',
      recommendedReleaseGroupId: opts.rg,
      recommendedReleaseGroupTitle: `Album ${opts.rg}`,
      createdAt: new Date(Date.now() - opts.ageDays * DAY),
      expiredAt:
        opts.expiredDaysAgo !== undefined ? new Date(Date.now() - opts.expiredDaysAgo * DAY) : null,
    })
    .returning({ id: schema.recommendations.id })
  return rec!.id
}

const statusOf = async (id: number) =>
  (await db.query.recommendations.findFirst({ where: (r, { eq }) => eq(r.id, id) }))?.status

describe('Discover queue', () => {
  it('expires undecided picks past the expiry and reports free slots', async () => {
    const old = await pick({ status: 'pending', ageDays: 31, score: 0.9, rg: 'apple:1' })
    await pick({ status: 'pending', ageDays: 2, score: 0.5, rg: 'apple:2' })

    expect(await freeDiscoverSlots(db, userId, prefs)).toBe(2)
    expect(await statusOf(old)).toBe('expired')
  })

  it('does not bring a very old pick straight back the moment it expires', async () => {
    const ancient = await pick({ status: 'pending', ageDays: 120, score: 0.95, rg: 'old' })
    expect(await refillDiscover(db, userId, prefs)).toBe(0)
    expect(await statusOf(ancient)).toBe('expired')
  })

  it('reports no room when the cap is reached', async () => {
    for (const rg of ['a', 'b', 'c', 'd'])
      await pick({ status: 'pending', ageDays: 1, score: 0.5, rg })
    expect(await freeDiscoverSlots(db, userId, prefs)).toBe(0)
  })

  it('brings back the best expired picks once they have been away long enough', async () => {
    const away = { status: 'expired', ageDays: 50, expiredDaysAgo: 20 }
    const best = await pick({ ...away, score: 0.9, rg: 'x1' })
    const next = await pick({ ...away, score: 0.8, rg: 'x2' })
    // Created long ago but only just expired: still away.
    const tooSoon = await pick({ ...away, expiredDaysAgo: 1, score: 0.99, rg: 'x3' })
    const worst = await pick({ ...away, score: 0.1, rg: 'x4' })
    await pick({ status: 'pending', ageDays: 1, score: 0.5, rg: 'p1' })

    expect(await refillDiscover(db, userId, prefs)).toBe(2)
    expect(await statusOf(best)).toBe('pending')
    expect(await statusOf(next)).toBe('pending')
    expect(await statusOf(tooSoon)).toBe('expired')
    expect(await statusOf(worst)).toBe('expired')
  })

  it('never brings back a blocked album', async () => {
    const id = await pick({
      status: 'expired',
      ageDays: 50,
      expiredDaysAgo: 20,
      score: 0.9,
      rg: 'blocked',
    })
    const rec = await db.query.recommendations.findFirst({ where: (r, { eq }) => eq(r.id, id) })
    await db.insert(schema.albumBlocks).values({
      userId,
      artistId: rec!.artistId,
      releaseGroupMbid: 'blocked',
    })
    expect(await refillDiscover(db, userId, prefs)).toBe(0)
    expect(await statusOf(id)).toBe('expired')
  })
})
