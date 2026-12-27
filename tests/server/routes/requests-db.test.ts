// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
// The request routes end to end against a real database: only the music
// catalog, the download target and the downloader are faked.
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import type { Database } from '@/db'
import { getRequestById } from '@/db/queries/requests'
import { getUserById } from '@/db/queries/users'
import * as schema from '@/db/schema'
import type { HonoEnv } from '@/server/types'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const cat = vi.hoisted(() => ({
  searchCatalog: vi.fn(),
  searchSongs: vi.fn(),
  getBestOf: vi.fn(),
  getArtist: vi.fn(),
  getAlbum: vi.fn(),
  findArtistByName: vi.fn(),
  findAlbum: vi.fn(),
}))
vi.mock('@/core/catalog/browse', async (orig) => ({
  ...(await orig<typeof import('@/core/catalog/browse')>()),
  ...cat,
}))
vi.mock('@/server/helpers/add-options', () => ({ buildAddOptions: vi.fn(async () => ({})) }))

const { requestRoutes } = await import('@/server/routes/requests')

let db: Database
let close: () => Promise<void>
let admin: number
let member: number
let n = 0

const target = {
  id: 'downloader-builtin',
  name: 'Downloader',
  type: 'downloader' as const,
  capabilities: ['addArtist', 'addAlbum'],
  addAlbum: vi.fn(async () => ({
    success: true,
    targetType: 'downloader',
    targetId: 0,
    externalId: 41,
  })),
  addArtist: vi.fn(async () => ({
    success: true,
    targetType: 'downloader',
    targetId: 0,
    externalId: 'key',
  })),
  cancelAlbum: vi.fn(async () => ({ success: true, targetType: 'downloader', targetId: 0 })),
  cancelArtist: vi.fn(async () => ({ success: true, targetType: 'downloader', targetId: 0 })),
}
const planMissingSong = vi.fn()
const approvePlaylistDownloads = vi.fn(async () => true)
let downloaderOn = true

function app() {
  const deps = {
    db,
    getUserById: (id: number) => getUserById(db, id),
    getSettings: async () => ({ preferences: {} }),
    getEnabledTargetsForUser: async () => [target],
    downloaderService: {
      isEnabled: async () => downloaderOn,
      downloader: { planMissingSong },
      target: { id: 'downloader-builtin' },
    },
    approvePlaylistDownloads,
  }
  const a = new Hono<HonoEnv>()
  a.use('*', async (c, next) => {
    const as = c.req.header('x-as')
    if (as) c.set('userId', Number(as))
    return next()
  })
  a.route('/', requestRoutes(deps as never))
  return a
}

const call = (as: number | null, method: string, path: string, body?: unknown) =>
  app().request(path, {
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
  downloaderOn = true
  for (const t of [
    schema.requests,
    schema.recommendations,
    schema.recommendationBatches,
    schema.artists,
    schema.libraryAlbums,
    schema.libraryArtists,
    schema.playlists,
  ]) {
    await db.delete(t)
  }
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
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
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
    sourceAlbumId: `${artist}/${album}`,
    sourceArtistId: artist,
    title: album,
    titleNormalized: normalizeAlbumTitle(album),
  })
}

const browseAlbum = (id: string, title: string) => ({
  id,
  title,
  artistName: 'Blur',
  artistId: 'apple:1',
  kind: 'album',
  releaseDate: '1994-04-25',
})

describe('search', () => {
  it('lists albums and artists, marking albums already in the library', async () => {
    await own('Blur', 'Parklife')
    cat.searchCatalog.mockResolvedValue({
      albums: [browseAlbum('apple:10', 'Parklife'), browseAlbum('apple:11', '13')],
      artists: [{ id: 'apple:1', name: 'Blur', genres: ['Rock'] }],
    })
    const res = await call(member, 'GET', '/api/v1/requests/search?q=blur')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      albums: Array<{ albumId: string; alreadyOwned: boolean }>
      artists: unknown[]
    }
    expect(body.albums.map((a) => [a.albumId, a.alreadyOwned])).toEqual([
      ['apple:10', true],
      ['apple:11', false],
    ])
    expect(body.artists).toHaveLength(1)

    cat.searchCatalog.mockRejectedValue(new Error('down'))
    expect((await call(member, 'GET', '/api/v1/requests/search?q=blur')).status).toBe(502)
    expect((await call(null, 'GET', '/api/v1/requests/search?q=blur')).status).toBe(401)
  })

  it('lists each song once', async () => {
    cat.searchSongs.mockResolvedValue([
      { id: 'apple:1', title: 'Song 2', artistName: 'Blur', isrc: 'GB1', album: { title: 'Blur' } },
      { id: 'apple:2', title: 'Song 2', artistName: 'Blur', isrc: 'GB1' },
      { id: 'apple:3', title: 'Tender', artistName: 'Blur' },
    ])
    const body = (await (
      await call(member, 'GET', '/api/v1/requests/search-tracks?q=blur')
    ).json()) as {
      tracks: Array<{ trackId: string; inLibrary: boolean }>
    }
    expect(body.tracks.map((t) => [t.trackId, t.inLibrary])).toEqual([
      ['apple:1', false],
      ['apple:3', false],
    ])
    cat.searchSongs.mockRejectedValue(new Error('down'))
    expect((await call(member, 'GET', '/api/v1/requests/search-tracks?q=x')).status).toBe(502)
  })
})

describe('artist and album pages', () => {
  it('shows an artist by catalog id, by name, or by an older MusicBrainz id', async () => {
    await own('Blur', 'Parklife')
    cat.getArtist.mockResolvedValue({
      artist: { id: 'apple:1', name: 'Blur', genres: [] },
      albums: [browseAlbum('apple:10', 'Parklife')],
    })
    cat.findArtistByName.mockResolvedValue({ id: 'apple:1', name: 'Blur' })

    const byId = (await (await call(member, 'GET', '/api/v1/requests/artist/apple:1')).json()) as {
      albums: Array<{ owned: boolean }>
    }
    expect(byId.albums[0]?.owned).toBe(true)
    expect((await call(member, 'GET', '/api/v1/requests/artist/name:Blur')).status).toBe(200)

    const mbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711'
    await db.insert(schema.artists).values({ artistKey: mbid, musicbrainzId: mbid, name: 'Blur' })
    const byMbid = (await (
      await call(member, 'GET', `/api/v1/requests/artist/${mbid}`)
    ).json()) as {
      artistMbid?: string
    }
    expect(byMbid.artistMbid).toBe(mbid)
    expect(cat.findArtistByName).toHaveBeenLastCalledWith('Blur')

    expect((await call(member, 'GET', '/api/v1/requests/artist/garbage')).status).toBe(400)
    cat.getArtist.mockResolvedValue(null)
    expect((await call(member, 'GET', '/api/v1/requests/artist/apple:404')).status).toBe(404)
  })

  it("offers an artist's best-ofs, or their top songs when there are none", async () => {
    await own('Blur', 'The Best Of')
    const pick = { songs: 18, hits: 14, of: 20, missing: ['Tracy Jacks'] }
    cat.getBestOf.mockResolvedValue({
      albums: Array.from({ length: 7 }, (_, i) => ({
        ...pick,
        album: browseAlbum(`apple:${i}`, i === 0 ? 'The Best Of' : `Hits ${i}`),
      })),
      topSongs: [{ id: 'apple:9', title: 'Song 2', artistName: 'Blur' }],
      seasonal: { album: browseAlbum('apple:77', 'Blur Christmas'), songs: 12 },
    })
    const url = '/api/v1/requests/artist/apple:1/best-of'
    type Body = {
      seasonal: unknown
      albums: Array<Record<string, unknown>>
      topSongs: Array<{ owned: boolean }>
    }
    const body = (await (await call(member, 'GET', url)).json()) as Body
    expect(body.albums).toHaveLength(5)
    expect(body.albums[0]).toMatchObject({ albumId: 'apple:0', owned: true, ...pick })
    expect(body.albums[1]?.owned).toBe(false)
    expect(body.topSongs).toEqual([])
    expect(body.seasonal).toMatchObject({ albumId: 'apple:77', songs: 12, owned: false })

    cat.getBestOf.mockResolvedValue({
      albums: [],
      topSongs: [{ id: 'apple:9', title: 'Song 2', artistName: 'Blur' }],
    })
    const none = (await (await call(member, 'GET', url)).json()) as Body
    expect(none.topSongs).toMatchObject([{ trackId: 'apple:9', title: 'Song 2', owned: false }])

    expect((await call(null, 'GET', url)).status).toBe(401)
    expect((await call(member, 'GET', '/api/v1/requests/artist/garbage/best-of')).status).toBe(400)
    cat.getBestOf.mockResolvedValue(null)
    expect((await call(member, 'GET', url)).status).toBe(404)
    cat.getBestOf.mockRejectedValue(new Error('down'))
    expect((await call(member, 'GET', url)).status).toBe(502)
  })

  it('shows an album, finding an older one by the request that named it', async () => {
    cat.getAlbum.mockResolvedValue({
      album: browseAlbum('apple:10', 'Parklife'),
      tracks: [{ title: 'Girls & Boys', trackNumber: 1, durationMs: 290_000 }],
    })
    const page = (await (await call(member, 'GET', '/api/v1/requests/album/apple:10')).json()) as {
      tracks: unknown[]
      alreadyOwned: boolean
    }
    expect(page).toMatchObject({
      alreadyOwned: false,
      tracks: [{ title: 'Girls & Boys', position: 1 }],
    })

    const rg = 'b1392450-e666-3926-a536-22c65f834433'
    await db.insert(schema.requests).values({
      requestedByUserId: member,
      kind: 'album',
      artistMbid: '',
      artistName: 'Blur',
      releaseGroupMbid: rg,
      albumTitle: 'Parklife',
    })
    cat.findAlbum.mockResolvedValue({ id: 'apple:10' })
    const old = (await (await call(member, 'GET', `/api/v1/requests/album/${rg}`)).json()) as {
      releaseGroupMbid: string
    }
    expect(old.releaseGroupMbid).toBe(rg)
    expect(cat.findAlbum).toHaveBeenCalledWith('Blur', 'Parklife')

    expect((await call(member, 'GET', '/api/v1/requests/album/nope')).status).toBe(400)
    cat.getAlbum.mockResolvedValue(null)
    expect((await call(member, 'GET', '/api/v1/requests/album/apple:404')).status).toBe(404)
  })
})

describe('creating requests', () => {
  const album = { kind: 'album', artistName: 'Blur', albumId: 'apple:10', albumTitle: 'Parklife' }

  it("sends an admin's album straight to the downloader; a member's waits", async () => {
    const res = await call(admin, 'POST', '/api/v1/requests', album)
    expect(res.status).toBe(201)
    const created = (await res.json()) as { id: number; status: string }
    expect(created.status).toBe('dispatched')
    expect(target.addAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ catalogAlbumId: 'apple:10', artistName: 'Blur' }),
      expect.objectContaining({ requestId: created.id }),
    )
    // Asking again returns the same request.
    const again = await call(admin, 'POST', '/api/v1/requests', album)
    expect(again.status).toBe(200)

    const pending = (await (await call(member, 'POST', '/api/v1/requests', album)).json()) as {
      status: string
    }
    expect(pending.status).toBe('pending')
  })

  it('refuses an album already in the library', async () => {
    await own('Blur', 'Parklife')
    expect((await call(member, 'POST', '/api/v1/requests', album)).status).toBe(409)
  })

  it('needs confirmation before an admin fetches a whole discography', async () => {
    const artist = { kind: 'artist', artistName: 'Blur', artistId: 'apple:1' }
    const unconfirmed = (await (await call(admin, 'POST', '/api/v1/requests', artist)).json()) as {
      status: string
    }
    expect(unconfirmed.status).toBe('pending')
    await db.delete(schema.requests)
    const confirmed = (await (
      await call(admin, 'POST', '/api/v1/requests', {
        ...artist,
        monitorOption: 'new_ask',
        confirmed: true,
      })
    ).json()) as { status: string }
    expect(confirmed.status).toBe('dispatched')
    expect(target.addArtist).toHaveBeenCalled()
  })

  it('downloads a requested song, and fails cleanly with the downloader off', async () => {
    planMissingSong.mockResolvedValue({ outcome: 'queued', downloadId: 5 })
    const song = { kind: 'track', artistName: 'Blur', trackTitle: 'Song 2', durationMs: 122_000 }
    const ok = (await (await call(admin, 'POST', '/api/v1/requests', song)).json()) as {
      targetActions: Record<string, { externalId: number }>
    }
    expect(ok.targetActions['downloader-builtin']?.externalId).toBe(5)

    await db.delete(schema.requests)
    downloaderOn = false
    const off = (await (await call(admin, 'POST', '/api/v1/requests', song)).json()) as {
      status: string
    }
    expect(off.status).toBe('failed')

    await db.delete(schema.requests)
    downloaderOn = true
    planMissingSong.mockRejectedValue(new Error('catalog down'))
    const err = (await (await call(admin, 'POST', '/api/v1/requests', song)).json()) as {
      status: string
    }
    expect(err.status).toBe('failed')
  })
})

describe('listing and dismissing', () => {
  it('lists my requests, and dismisses one (cancelling its download)', async () => {
    const created = (await (
      await call(admin, 'POST', '/api/v1/requests', {
        kind: 'album',
        artistName: 'Blur',
        albumId: 'apple:10',
        albumTitle: 'Parklife',
      })
    ).json()) as { id: number }
    const list = (await (
      await call(admin, 'GET', '/api/v1/requests?libraryStatus=open')
    ).json()) as {
      total: number
      retryingFailed: boolean
    }
    expect(list).toMatchObject({ total: 1, retryingFailed: false })

    expect((await call(member, 'POST', `/api/v1/requests/${created.id}/dismiss`)).status).toBe(404)
    target.cancelAlbum.mockResolvedValueOnce({ success: false, error: 'busy' } as never)
    expect((await call(admin, 'POST', `/api/v1/requests/${created.id}/dismiss`)).status).toBe(502)
    expect((await call(admin, 'POST', `/api/v1/requests/${created.id}/dismiss`)).status).toBe(204)
    expect(target.cancelAlbum).toHaveBeenLastCalledWith(41, { requestId: created.id })
  })

  it('clears the Added to Library tab', async () => {
    await db.insert(schema.requests).values({
      requestedByUserId: member,
      kind: 'album',
      artistMbid: '',
      artistName: 'Blur',
      albumTitle: 'Parklife',
      libraryConfirmedAt: new Date(),
    })
    const res = (await (await call(member, 'POST', '/api/v1/requests/dismiss-all')).json()) as {
      count: number
    }
    expect(res.count).toBe(1)
  })
})

describe('the approval queue', () => {
  async function memberAlbum(title: string) {
    return (await (
      await call(member, 'POST', '/api/v1/requests', {
        kind: 'album',
        artistName: 'Blur',
        albumId: `apple:${title.length}`,
        albumTitle: title,
      })
    ).json()) as { id: number }
  }

  it('is admin-only, and drops requests that arrived in the meantime', async () => {
    await memberAlbum('Parklife')
    await memberAlbum('Leisure')
    await own('Blur', 'Leisure')
    expect((await call(member, 'GET', '/api/v1/requests/pending')).status).toBe(403)
    const items = (await (await call(admin, 'GET', '/api/v1/requests/pending')).json()) as Array<{
      albumTitle: string
    }>
    expect(items.map((r) => r.albumTitle)).toEqual(['Parklife'])
  })

  it('approves and rejects, once', async () => {
    const a = await memberAlbum('Parklife')
    const approved = (await (
      await call(admin, 'POST', `/api/v1/requests/${a.id}/approve`)
    ).json()) as {
      status: string
    }
    expect(approved.status).toBe('dispatched')
    expect((await call(admin, 'POST', `/api/v1/requests/${a.id}/approve`)).status).toBe(409)

    const b = await memberAlbum('Leisure')
    const rejected = await call(admin, 'POST', `/api/v1/requests/${b.id}/reject`, {
      rejectionReason: 'not now',
    })
    expect(((await rejected.json()) as { status: string }).status).toBe('rejected')
    expect((await call(admin, 'POST', `/api/v1/requests/${b.id}/reject`, {})).status).toBe(409)
    expect((await call(admin, 'POST', '/api/v1/requests/999999/approve')).status).toBe(404)
    expect((await call(admin, 'POST', '/api/v1/requests/999999/reject', {})).status).toBe(404)
  })

  it('approves a whole discography only when confirmed, in the scope the admin picks', async () => {
    const r = (await (
      await call(member, 'POST', '/api/v1/requests', {
        kind: 'artist',
        artistName: 'Blur',
        artistId: 'apple:1',
      })
    ).json()) as { id: number }
    expect((await call(admin, 'POST', `/api/v1/requests/${r.id}/approve`)).status).toBe(400)
    const ok = await call(admin, 'POST', `/api/v1/requests/${r.id}/approve`, {
      confirmed: true,
      monitorOption: 'new',
    })
    expect(ok.status).toBe(200)
    expect((await getRequestById(db, r.id))?.monitorOption).toBe('new')
  })

  it("approves a playlist's missing songs", async () => {
    const [pl] = await db
      .insert(schema.playlists)
      .values({
        userId: member,
        name: 'Mix',
        strategy: 'daily',
      } as typeof schema.playlists.$inferInsert)
      .returning()
    expect(
      (await call(member, 'GET', `/api/v1/playlists/${pl!.id}/download-approval`)).status,
    ).toBe(200)
    const asked = await call(member, 'POST', `/api/v1/playlists/${pl!.id}/download-approval`)
    expect(asked.status).toBe(201)
    const state = (await (
      await call(member, 'GET', `/api/v1/playlists/${pl!.id}/download-approval`)
    ).json()) as {
      state: string
    }
    expect(state.state).toBe('waiting')
    expect(
      (
        (await (
          await call(member, 'POST', `/api/v1/playlists/${pl!.id}/download-approval`)
        ).json()) as {
          state: string
        }
      ).state,
    ).toBe('waiting')

    const [req] = await db
      .select()
      .from(schema.requests)
      .where(eq(schema.requests.kind, 'playlist'))
    const ok = (await (
      await call(admin, 'POST', `/api/v1/requests/${req!.id}/approve`)
    ).json()) as {
      status: string
    }
    expect(ok.status).toBe('dispatched')
    expect(approvePlaylistDownloads).toHaveBeenCalledWith(pl!.id)

    expect((await call(admin, 'GET', `/api/v1/playlists/${pl!.id}/download-approval`)).status).toBe(
      404,
    )
    expect((await call(member, 'GET', '/api/v1/playlists/abc/download-approval')).status).toBe(400)
  })
})

describe('retries and handover', () => {
  async function failed(userId: number, extra: Partial<typeof schema.requests.$inferInsert> = {}) {
    const [r] = await db
      .insert(schema.requests)
      .values({
        requestedByUserId: userId,
        kind: 'album',
        artistMbid: '',
        artistName: 'Blur',
        albumTitle: 'Parklife',
        catalogAlbumId: 'apple:10',
        status: 'failed',
        ...extra,
      })
      .returning()
    return r!
  }

  it('retries one request for its owner or an admin', async () => {
    const r = await failed(member)
    const other = await db
      .insert(schema.users)
      .values({ username: `other${n}`, passwordHash: 'x' })
      .returning({ id: schema.users.id })
    expect((await call(other[0]!.id, 'POST', `/api/v1/requests/${r.id}/retry`)).status).toBe(403)
    const ok = (await (await call(member, 'POST', `/api/v1/requests/${r.id}/retry`)).json()) as {
      status: string
    }
    expect(ok.status).toBe('dispatched')
    expect((await call(admin, 'POST', `/api/v1/requests/${r.id}/retry`)).status).toBe(409)
    expect((await call(admin, 'POST', '/api/v1/requests/999999/retry')).status).toBe(404)
  })

  it('retries every failed request in the background', async () => {
    await failed(member)
    await failed(member, { albumTitle: 'Leisure', catalogAlbumId: 'apple:11' })
    const res = await call(member, 'POST', '/api/v1/requests/retry-failed')
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ retrying: 2 })
    await vi.waitFor(async () => {
      const rows = await db.select().from(schema.requests)
      expect(rows.every((r) => r.status === 'dispatched')).toBe(true)
    })
    expect(await (await call(member, 'POST', '/api/v1/requests/retry-failed')).json()).toEqual({
      retrying: 0,
    })
  })

  it('hands requests another engine never finished to the downloader', async () => {
    await failed(member, { status: 'dispatched', targetActions: { lidarr: { status: 'added' } } })
    expect((await call(member, 'GET', '/api/v1/requests/stranded')).status).toBe(403)
    expect(await (await call(admin, 'GET', '/api/v1/requests/stranded')).json()).toEqual({
      count: 1,
      handingOver: false,
    })
    const res = await call(admin, 'POST', '/api/v1/requests/stranded/handover')
    expect(res.status).toBe(202)
    await vi.waitFor(async () => {
      const [row] = await db.select().from(schema.requests)
      expect(row?.targetActions).toHaveProperty('downloader-builtin')
    })
    expect(await (await call(admin, 'POST', '/api/v1/requests/stranded/handover')).json()).toEqual({
      handingOver: 0,
    })
  })
})
