// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { convertCatalogIds } from '@/core/migrate/catalog-ids'
import type { Database } from '@/db'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const RG = 'b1392450-e666-3926-a536-22c65f834433'
const MB_ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'

let db: Database
let close: () => Promise<void>
let userId: number
let n = 0

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  await db.delete(schema.recommendations)
  await db.delete(schema.requests)
  await db.delete(schema.followedArtists)
  await db.delete(schema.artists)
  const [u] = await db
    .insert(schema.users)
    .values({ username: `cat${Date.now()}${n++}`, passwordHash: 'x' })
    .returning({ id: schema.users.id })
  userId = u!.id
})

const lookups = {
  findAlbum: vi.fn(async (artist: string, title: string) =>
    title === 'OK Computer'
      ? {
          id: 'apple:1097861387',
          title,
          artistName: artist,
          kind: 'album' as const,
          coverUrl: 'https://img/ok.jpg',
        }
      : null,
  ),
  findArtistByName: vi.fn(async (name: string) =>
    name === 'Radiohead' ? { id: 'apple:657515', name, genres: [] } : null,
  ),
}

describe('convertCatalogIds', () => {
  it('moves old album requests, picks, follows and artists onto catalog ids', async () => {
    const [artist] = await db
      .insert(schema.artists)
      .values({ artistKey: MB_ARTIST, musicbrainzId: MB_ARTIST, name: 'Radiohead' })
      .returning()
    const [batch] = await db
      .insert(schema.recommendationBatches)
      .values({ status: 'completed' })
      .returning()
    const [rec] = await db
      .insert(schema.recommendations)
      .values({
        artistId: artist!.id,
        batchId: batch!.id,
        score: 0.9,
        kind: 'album',
        recommendedReleaseGroupId: RG,
        recommendedReleaseGroupTitle: 'OK Computer',
      })
      .returning()
    const [req] = await db
      .insert(schema.requests)
      .values({
        requestedByUserId: userId,
        kind: 'album',
        artistMbid: MB_ARTIST,
        artistName: 'Radiohead',
        releaseGroupMbid: RG,
        albumTitle: 'OK Computer',
        status: 'dispatched',
      })
      .returning()
    await db
      .insert(schema.followedArtists)
      .values({ artistKey: MB_ARTIST, artistMbid: MB_ARTIST, artistName: 'Radiohead' })

    const result = await convertCatalogIds(db, lookups)
    expect(result).toMatchObject({ requests: 1, recommendations: 1, follows: 1, artists: 1 })

    const [r] = await db.select().from(schema.requests).where(eq(schema.requests.id, req!.id))
    expect(r).toMatchObject({ catalogAlbumId: 'apple:1097861387', releaseGroupMbid: null })
    const [p] = await db
      .select()
      .from(schema.recommendations)
      .where(eq(schema.recommendations.id, rec!.id))
    expect(p).toMatchObject({
      recommendedReleaseGroupId: 'apple:1097861387',
      recommendedCoverUrl: 'https://img/ok.jpg',
    })
    const [f] = await db.select().from(schema.followedArtists)
    expect(f?.artistKey).toBe('apple:657515')
    const [a] = await db.select().from(schema.artists)
    expect(a?.catalogArtistId).toBe('apple:657515')

    // Nothing left: the next run looks nothing up.
    expect((await convertCatalogIds(db, lookups)).looked).toBe(0)
  })

  it('stamps a row the catalog does not list, but retries one whose lookup failed', async () => {
    await db.insert(schema.requests).values([
      {
        requestedByUserId: userId,
        kind: 'album',
        artistMbid: '',
        artistName: 'Nobody',
        releaseGroupMbid: RG,
        albumTitle: 'Unlisted',
        status: 'dispatched',
      },
    ])
    await convertCatalogIds(db, lookups)
    const [unlisted] = await db.select().from(schema.requests)
    expect(unlisted?.catalogCheckedAt).not.toBeNull()
    expect(unlisted?.catalogAlbumId).toBeNull()

    await db.delete(schema.requests)
    await db.insert(schema.requests).values({
      requestedByUserId: userId,
      kind: 'album',
      artistMbid: '',
      artistName: 'Radiohead',
      releaseGroupMbid: RG,
      albumTitle: 'OK Computer',
      status: 'dispatched',
    })
    const failing = {
      ...lookups,
      findAlbum: vi.fn(async () => {
        throw new Error('network down')
      }),
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await convertCatalogIds(db, failing)
    warn.mockRestore()
    const [retry] = await db.select().from(schema.requests)
    expect(retry?.catalogCheckedAt).toBeNull()
  })

  it('stops, and trusts no miss, while the catalog is rate-limited', async () => {
    await db.insert(schema.requests).values({
      requestedByUserId: userId,
      kind: 'album',
      artistMbid: '',
      artistName: 'Nobody',
      releaseGroupMbid: RG,
      albumTitle: 'Unlisted',
      status: 'dispatched',
    })
    let limited = false
    const r = await convertCatalogIds(db, {
      ...lookups,
      findAlbum: vi.fn(async () => {
        limited = true // the lookup itself tripped the rate limit
        return null
      }),
      paused: () => limited,
    })
    const [row] = await db.select().from(schema.requests)
    expect(row?.catalogCheckedAt).toBeNull()
    expect(r.looked).toBe(1)
    // Still limited: the next run doesn't look anything up.
    expect((await convertCatalogIds(db, { ...lookups, paused: () => true })).looked).toBe(0)
  })

  it('drops a follow already present under its catalog id', async () => {
    await db.insert(schema.followedArtists).values([
      { artistKey: 'apple:657515', artistName: 'Radiohead' },
      { artistKey: MB_ARTIST, artistMbid: MB_ARTIST, artistName: 'Radiohead' },
    ])
    await convertCatalogIds(db, lookups)
    const follows = await db.select().from(schema.followedArtists)
    expect(follows.map((f) => f.artistKey)).toEqual(['apple:657515'])
  })
})
