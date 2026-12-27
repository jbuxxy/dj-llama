// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import {
  activityCounts,
  cancelDownload,
  canUserSeeDownload,
  claimNextDownload,
  countLibraryTracks,
  deleteLibraryTrack,
  enqueueDownload,
  findOwnedTrack,
  followArtist,
  followKey,
  getDownload,
  listActivity,
  listDownloads,
  listFollowedArtists,
  listUpgradeCandidates,
  markFollowChecked,
  markUpgradeChecked,
  otherArtistRequestOpen,
  requeueInFlightDownloads,
  unfollowArtist,
  updateDownload,
  upsertLibraryTrack,
} from '@/db/queries/downloads'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>
let member: number
let other: number
let n = 0

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  await db.delete(schema.libraryTracks)
  await db.delete(schema.downloads)
  await db.delete(schema.requests)
  await db.delete(schema.followedArtists)
  const users = await db
    .insert(schema.users)
    .values([
      { username: `m${n}`, passwordHash: 'x' },
      { username: `o${n}`, passwordHash: 'x' },
    ])
    .returning({ id: schema.users.id })
  n++
  member = users[0]!.id
  other = users[1]!.id
})

const track = (over: Partial<typeof schema.libraryTracks.$inferInsert> = {}) =>
  upsertLibraryTrack(db, {
    path: '/music/Blur/Parklife/01 Girls & Boys.flac',
    artistName: 'Blur',
    title: 'Girls & Boys',
    matchKey: 'blur::girls & boys',
    durationMs: 290_000,
    ...over,
  })

describe('the download queue', () => {
  it('reuses an album already queued under the same UPC or release group', async () => {
    const a = await enqueueDownload(db, {
      kind: 'album',
      artistName: 'Blur',
      title: 'Parklife',
      upc: '1',
    })
    const again = await enqueueDownload(db, {
      kind: 'album',
      artistName: 'Blur',
      title: 'Parklife',
      upc: '1',
    })
    expect(a.created).toBe(true)
    expect(again).toMatchObject({ created: false, row: { id: a.row.id } })

    const rg = { musicbrainz: { releaseGroupId: 'rg-9' } }
    const b = await enqueueDownload(db, {
      kind: 'album',
      artistName: 'Blur',
      title: '13',
      catalog: rg,
    })
    expect(
      (await enqueueDownload(db, { kind: 'album', artistName: 'Blur', title: '13', catalog: rg }))
        .row.id,
    ).toBe(b.row.id)

    // A finished download doesn't block a new one.
    await updateDownload(db, a.row.id, { status: 'imported' })
    expect(
      (
        await enqueueDownload(db, {
          kind: 'album',
          artistName: 'Blur',
          title: 'Parklife',
          upc: '1',
        })
      ).created,
    ).toBe(true)
  })

  it('reuses an album with no UPC by its catalog album id, then by artist and title', async () => {
    const yt = { album: { id: 'MPREb_x', provider: 'youtube' } }
    const a = await enqueueDownload(db, {
      kind: 'album',
      artistName: 'JD',
      title: 'Classics',
      catalog: yt,
    })
    expect(
      await enqueueDownload(db, {
        kind: 'album',
        artistName: 'JD',
        title: 'Classics',
        catalog: yt,
      }),
    ).toMatchObject({ created: false, row: { id: a.row.id } })

    const b = await enqueueDownload(db, { kind: 'album', artistName: 'Eels', title: 'Daisies' })
    expect(
      await enqueueDownload(db, { kind: 'album', artistName: 'EELS', title: 'daisies' }),
    ).toMatchObject({ created: false, row: { id: b.row.id } })
  })

  it('reuses a song by ISRC, or by artist and title when it has none', async () => {
    const s = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Song 2',
      isrc: 'X',
    })
    expect(
      (await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Song 2', isrc: 'X' }))
        .row.id,
    ).toBe(s.row.id)
    await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Tender' })
    expect(
      (await enqueueDownload(db, { kind: 'track', artistName: 'blur', title: 'TENDER' })).created,
    ).toBe(false)
    // An upgrade of an owned file is its own download.
    expect(
      (
        await enqueueDownload(db, {
          kind: 'track',
          artistName: 'Blur',
          title: 'Tender',
          replacesPath: '/music/Blur/13/01 Tender.mp3',
        })
      ).created,
    ).toBe(true)
  })

  it('reuses a download waiting for its retry', async () => {
    const a = await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Beetlebum' })
    const later = new Date(Date.now() + 3_600_000)
    await updateDownload(db, a.row.id, { status: 'not_found', nextAttemptAt: later })
    const again = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'Blur',
      title: 'Beetlebum',
    })
    expect(again).toMatchObject({ created: false, row: { id: a.row.id } })

    // Given up for good (no retry time): a new ask is a new download.
    await updateDownload(db, a.row.id, { status: 'failed', nextAttemptAt: null })
    expect(
      (await enqueueDownload(db, { kind: 'track', artistName: 'Blur', title: 'Beetlebum' }))
        .created,
    ).toBe(true)
  })

  it('reuses an original album that handed its song to the single', async () => {
    const input = {
      kind: 'album' as const,
      artistName: 'Eric Dark',
      title: 'The Compilation, Vol. 1',
      wantedTrackTitle: 'American Beauty',
      catalog: { song: { artistName: 'Eric Dark', title: 'American Beauty' } },
    }
    const a = await enqueueDownload(db, input)
    // Not found: the worker queues the single and leaves no retry time here.
    await updateDownload(db, a.row.id, { status: 'not_found', nextAttemptAt: null })
    expect(await enqueueDownload(db, input)).toMatchObject({
      created: false,
      row: { id: a.row.id },
    })

    // A plain album given up for good is still asked for afresh.
    const b = await enqueueDownload(db, { kind: 'album', artistName: 'X', title: 'Plain' })
    await updateDownload(db, b.row.id, { status: 'not_found', nextAttemptAt: null })
    expect(
      (await enqueueDownload(db, { kind: 'album', artistName: 'X', title: 'Plain' })).created,
    ).toBe(true)
  })

  it('claims queued work first, then retries that are due, never twice', async () => {
    const retry = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'retry' })
    await updateDownload(db, retry.row.id, {
      status: 'not_found',
      nextAttemptAt: new Date(Date.now() - 1000),
    })
    const later = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'later' })
    await updateDownload(db, later.row.id, {
      status: 'failed',
      nextAttemptAt: new Date(Date.now() + 3_600_000),
    })
    const fresh = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'fresh' })

    const first = await claimNextDownload(db)
    expect(first).toMatchObject({ id: fresh.row.id, status: 'searching', attempts: 1 })
    expect((await claimNextDownload(db))?.id).toBe(retry.row.id)
    expect(await claimNextDownload(db)).toBeNull()

    expect(await requeueInFlightDownloads(db)).toBe(2)
    expect((await getDownload(db, fresh.row.id))?.status).toBe('queued')
    expect(await getDownload(db, 999_999)).toBeNull()
  })

  it('lists by status, most recently updated first', async () => {
    const a = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'a' })
    const b = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'b' })
    await updateDownload(db, a.row.id, { status: 'imported' })
    await db
      .update(schema.downloads)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.downloads.id, b.row.id))
    expect((await listDownloads(db)).map((r) => r.id)).toEqual([a.row.id, b.row.id])
    expect((await listDownloads(db, { statuses: ['queued'] })).map((r) => r.id)).toEqual([b.row.id])
    expect(await listDownloads(db, { limit: 1 })).toHaveLength(1)
  })
})

describe('library tracks', () => {
  it('finds an owned copy by ISRC, or by name within 3 seconds', async () => {
    await track({ isrc: 'GB1' })
    await track({
      path: '/music/Blur/Live/Girls & Boys.flac',
      isrc: null,
      durationMs: 400_000,
    })
    expect((await findOwnedTrack(db, { isrc: 'GB1', matchKey: 'nope' }))?.isrc).toBe('GB1')
    expect(
      (await findOwnedTrack(db, { matchKey: 'blur::girls & boys', durationMs: 292_000 }))
        ?.durationMs,
    ).toBe(290_000)
    expect(
      (await findOwnedTrack(db, { matchKey: 'blur::girls & boys', durationMs: 399_000 }))
        ?.durationMs,
    ).toBe(400_000)
    expect(
      await findOwnedTrack(db, { matchKey: 'blur::girls & boys', durationMs: 100_000 }),
    ).toBeNull()
    expect(await findOwnedTrack(db, { matchKey: 'blur::girls & boys' })).not.toBeNull()
    // Only on that album, whatever its edition is called.
    const only = (matchKey: string, albumTitle: string) =>
      findOwnedTrack(db, { matchKey, onAlbum: albumTitle })
    await upsertLibraryTrack(db, {
      path: '/m/single.mp3',
      artistName: 'Blur',
      albumTitle: 'Country House',
      title: 'Country House',
      matchKey: 'blur::country house',
      qualityTier: 'standard',
      source: 'scan',
    })
    expect(await only('blur::country house', 'The Great Escape')).toBeNull()
    expect(await only('blur::country house', 'Country House (Deluxe Edition)')).not.toBeNull()
  })

  it('upserts by path, counts and deletes', async () => {
    await track()
    await track({ title: 'Girls and Boys' })
    expect(await countLibraryTracks(db)).toBe(1)
    const [row] = await db.select().from(schema.libraryTracks)
    expect(row?.title).toBe('Girls and Boys')
    await deleteLibraryTrack(db, row!.path)
    expect(await countLibraryTracks(db)).toBe(0)
  })

  it('offers files below the preferred quality for an upgrade, weekly', async () => {
    await track({ path: '/music/a.mp3', qualityTier: 'standard' })
    await track({ path: '/music/b.flac', qualityTier: 'lossless' })
    await track({ path: '/elsewhere/c.mp3', qualityTier: 'standard' })
    await track({ path: '/music/d.mp3', qualityTier: 'standard' })
    await enqueueDownload(db, {
      kind: 'track',
      artistName: 'X',
      title: 'd',
      replacesPath: '/music/d.mp3',
    })

    const opts = { musicRoot: '/music/', belowTiers: ['standard'], limit: 10 }
    expect((await listUpgradeCandidates(db, opts)).map((t) => t.path)).toEqual(['/music/a.mp3'])
    expect(await listUpgradeCandidates(db, { ...opts, belowTiers: [] })).toEqual([])

    await markUpgradeChecked(db, ['/music/a.mp3'])
    await markUpgradeChecked(db, [])
    expect(await listUpgradeCandidates(db, opts)).toEqual([])
  })
})

describe('activity', () => {
  it('groups downloads by what they need, and shows members only their own', async () => {
    const [pl] = await db
      .insert(schema.playlists)
      .values({
        userId: member,
        name: 'Mix',
        strategy: 'daily',
      } as typeof schema.playlists.$inferInsert)
      .returning()
    const mine = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'A',
      title: 'mine',
      playlistId: pl!.id,
      catalog: { coverUrl: 'https://img/c.jpg' },
    })
    const stuck = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'A',
      title: 'stuck',
      requestedByUserId: member,
    })
    await updateDownload(db, stuck.row.id, { status: 'failed', attempts: 4 })
    // Not found anywhere after many tries: still just waiting (weekly recheck).
    const notFound = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'A',
      title: 'not found',
      requestedByUserId: other,
    })
    await updateDownload(db, notFound.row.id, { status: 'not_found', attempts: 8 })
    const waiting = await enqueueDownload(db, {
      kind: 'track',
      artistName: 'A',
      title: 'waiting',
      requestedByUserId: other,
    })
    await updateDownload(db, waiting.row.id, { status: 'failed', attempts: 1 })
    const done = await enqueueDownload(db, { kind: 'track', artistName: 'A', title: 'done' })
    await cancelDownload(db, done.row.id)
    await enqueueDownload(db, {
      kind: 'track',
      artistName: 'A',
      title: 'upgrade',
      replacesPath: '/music/x.mp3',
    })

    expect(await activityCounts(db, null)).toEqual({
      progress: 1,
      attention: 1,
      waiting: 2,
      done: 1,
    })
    expect(await activityCounts(db, member)).toEqual({
      progress: 1,
      attention: 1,
      waiting: 0,
      done: 0,
    })

    const [row] = await listActivity(db, {
      bucket: 'progress',
      userId: member,
      limit: 10,
      offset: 0,
    })
    expect(row).toMatchObject({
      id: mine.row.id,
      playlistName: 'Mix',
      coverUrl: 'https://img/c.jpg',
      childCount: 0,
      triedCount: 0,
    })
    expect(
      await listActivity(db, { bucket: 'waiting', userId: member, limit: 10, offset: 0 }),
    ).toEqual([])
    expect((await getDownload(db, done.row.id))?.error).toBe('Cancelled')

    expect(await canUserSeeDownload(db, stuck.row.id, member)).toBe(true)
    expect(await canUserSeeDownload(db, waiting.row.id, member)).toBe(false)
  })
})

describe('the queue', () => {
  it('lists what is running first, then what is next in the order it is claimed', async () => {
    const row = (title: string, status: string, minute: number) => ({
      kind: 'track',
      title,
      status,
      artistName: 'Queue',
      requestedByUserId: member,
      createdAt: new Date(2026, 0, 1, 0, minute),
      updatedAt: new Date(2026, 0, 2, 0, 60 - minute),
    })
    await db
      .insert(schema.downloads)
      .values([
        row('second', 'queued', 2),
        row('first', 'queued', 1),
        row('running', 'downloading', 3),
        row('filing', 'importing', 4),
      ])
    const items = await listActivity(db, {
      bucket: 'progress',
      userId: member,
      limit: 10,
      offset: 0,
    })
    expect(items.filter((i) => i.artistName === 'Queue').map((i) => i.title)).toEqual([
      'filing',
      'running',
      'first',
      'second',
    ])
  })
})

describe('a copy chosen by hand', () => {
  it('is listed and claimed ahead of older downloads', async () => {
    await db.delete(schema.downloads)
    const row = (title: string, minute: number, catalog: Record<string, unknown> | null) => ({
      kind: 'album',
      title,
      artistName: 'Pick',
      requestedByUserId: member,
      createdAt: new Date(2026, 0, 1, 0, minute),
      catalog,
    })
    await db
      .insert(schema.downloads)
      .values([
        row('oldest', 1, null),
        row('older', 2, {}),
        row('linked', 3, { manualPick: { source: 'deezer' } }),
      ])
    const items = await listActivity(db, {
      bucket: 'progress',
      userId: member,
      limit: 10,
      offset: 0,
    })
    expect(items.map((i) => i.title)).toEqual(['linked', 'oldest', 'older'])
    expect((await claimNextDownload(db))?.title).toBe('linked')
    expect((await claimNextDownload(db))?.title).toBe('oldest')
  })
})

describe('artist requests and follows', () => {
  it('knows when another open request covers the same artist', async () => {
    const [r] = await db
      .insert(schema.requests)
      .values({ requestedByUserId: member, kind: 'artist', artistMbid: '', artistName: 'Pulp' })
      .returning()
    expect(await otherArtistRequestOpen(db, 'pulp')).toBe(true)
    expect(await otherArtistRequestOpen(db, 'Pulp', r!.id)).toBe(false)
    await db
      .update(schema.requests)
      .set({ status: 'rejected' })
      .where(eq(schema.requests.id, r!.id))
    expect(await otherArtistRequestOpen(db, 'Pulp')).toBe(false)
  })

  it('keys follows by MusicBrainz id, catalog id, then name', async () => {
    expect(followKey({ mbid: 'm', catalogId: 'apple:1', name: 'X' })).toBe('m')
    expect(followKey({ catalogId: 'apple:1', name: 'X' })).toBe('apple:1')
    expect(followKey({ name: 'Blur' })).toBe('name:blur')

    await followArtist(db, { catalogId: 'apple:1', name: 'Blur' }, member)
    await followArtist(db, { name: 'Pulp' })
    const [first] = await listFollowedArtists(db)
    await markFollowChecked(db, first!.id)
    const after = await listFollowedArtists(db)
    expect(after.find((f) => f.id === first!.id)?.lastCheckedAt).toBeInstanceOf(Date)
    expect(after.find((f) => f.artistKey === 'apple:1')?.userId).toBe(member)

    await unfollowArtist(db, 'apple:1')
    expect((await listFollowedArtists(db)).map((f) => f.artistName)).toEqual(['Pulp'])
  })
})
