// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: captured in a mock factory */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RESYNC_SETTLE_MS, SCAN_BATCH_MS } from '@/core/acquire/plex-pacing'
import type { SourceHealth } from '@/core/acquire/resilience'
import type { Database } from '@/db'
import { followArtist, listFollowedArtists, upsertLibraryTrack } from '@/db/queries/downloads'
import { updateSettings } from '@/db/queries/settings'
import * as schema from '@/db/schema'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

// Everything the service talks to outside the database is faked: the worker,
// the catalog, Plex and the download sources.
const h = vi.hoisted(() => ({
  worker: {} as Record<string, ReturnType<typeof vi.fn>>,
  workerDeps: null as null | Record<string, (...a: never[]) => unknown>,
  targetDeps: null as null | Record<string, (...a: never[]) => unknown>,
  artistAlbums: vi.fn(),
  getAlbum: vi.fn(),
  getArtist: vi.fn(),
  findArtistByName: vi.fn(),
  plex: {
    getMusicSections: vi.fn(),
    listFolders: vi.fn(),
    refreshSectionPath: vi.fn(),
  },
  detect: vi.fn(),
  sourceTests: { deezer: vi.fn(), soulseek: vi.fn(), usenet: vi.fn(), youtube: vi.fn() },
  made: [] as string[],
}))

vi.mock('@/core/acquire/worker', () => ({
  createDownloader: (deps: Record<string, (...a: never[]) => unknown>) => {
    h.workerDeps = deps
    h.worker = {
      planAlbumByTitle: vi.fn(),
      planCatalogAlbum: vi.fn(async () => ({ outcome: 'queued', downloadId: 1 })),
      planUpgrade: vi.fn(async () => ({ created: true })),
      stop: vi.fn(async () => {}),
    }
    return h.worker
  },
}))
const present = vi.hoisted(() => vi.fn(async (_path: string) => true))
vi.mock('@/core/acquire/import', async (orig) => ({
  ...(await orig<typeof import('@/core/acquire/import')>()),
  exists: present,
}))
vi.mock('@/core/targets/downloader', () => ({
  createDownloaderTarget: (deps: Record<string, (...a: never[]) => unknown>) => {
    h.targetDeps = deps
    return { type: 'downloader' }
  },
}))
vi.mock('@/core/catalog', () => ({
  createCatalog: () => ({ artistAlbums: h.artistAlbums }),
}))
vi.mock('@/core/catalog/browse', () => ({
  getAlbum: h.getAlbum,
  getArtist: h.getArtist,
  findArtistByName: h.findArtistByName,
  parseCatalogId: (id: string) => {
    const i = id.indexOf(':')
    return i > 0 ? [id.slice(0, i), id.slice(i + 1)] : null
  },
}))
vi.mock('@/core/clients/plex', () => ({ createPlexClient: () => h.plex }))
vi.mock('@/core/acquire/plex-folder', async (orig) => ({
  ...(await orig<typeof import('@/core/acquire/plex-folder')>()),
  detectPlexMusicFolder: h.detect,
  localFolders: async () => ['Blur'],
}))
for (const [mod, id, fn] of [
  ['@/core/acquire/sources/deezer', 'deezer', 'createDeezerSource'],
  ['@/core/acquire/sources/slskd', 'soulseek', 'createSlskdSource'],
  ['@/core/acquire/sources/usenet', 'usenet', 'createUsenetSource'],
  ['@/core/acquire/sources/youtube', 'youtube', 'createYoutubeSource'],
] as const) {
  vi.doMock(mod, () => ({
    [fn]: () => {
      h.made.push(id)
      return { id, testConnection: h.sourceTests[id] }
    },
  }))
}

const { createDownloaderService } = await import('@/core/acquire/service')

let db: Database
let close: () => Promise<void>
let userId: number
let n = 0
let svc: ReturnType<typeof createDownloaderService>
const resync = vi.fn(async () => {})
let busy = false

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  vi.clearAllMocks()
  h.made.length = 0
  await db.delete(schema.followedArtists)
  await db.delete(schema.requests)
  await db.delete(schema.libraryTracks)
  await db.delete(schema.downloads)
  const [u] = await db
    .insert(schema.users)
    .values({ username: `svc${n++}`, passwordHash: 'x', isAdmin: true })
    .returning({ id: schema.users.id })
  userId = u!.id
  await db.delete(schema.settings)
  await updateSettings(db, { downloaderEnabled: true, musicRootPath: '/music' } as never)
  busy = false
  svc = createDownloaderService({ db, resyncPlaylist: resync, playlistsBusy: () => busy })
})
afterEach(async () => {
  vi.useRealTimers()
  await svc.stop()
})

const album = (over: Record<string, unknown> = {}) => ({
  provider: 'apple',
  id: '1',
  title: 'The Ballad of Darren',
  artistName: 'Blur',
  releaseDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
  isCompilation: false,
  isSingle: false,
  trackCount: 10,
  ...over,
})

describe('downloader settings', () => {
  it('reports enabled, paths and quality from Settings', async () => {
    expect(await svc.isEnabled()).toBe(true)
    expect(await h.workerDeps!.paths!()).toEqual({
      musicRoot: '/music',
      workRoot: '/downloads/djllama',
    })
    expect(await h.workerDeps!.range!()).toEqual({
      minimum: 'standard',
      preferred: 'high',
      maximum: 'lossless',
    })
    await updateSettings(db, { downloaderEnabled: false } as never)
    expect(await svc.isEnabled()).toBe(false)
    expect(await h.workerDeps!.paths!()).toBeNull()
  })

  it('builds only configured sources, in the chosen order, minus switched-off ones', async () => {
    await updateSettings(db, {
      deezerArl: 'arl',
      slskdUrl: 'http://slskd',
      slskdDownloadsPath: '/slskd',
      downloaderSourceOrder: ['youtube', 'soulseek', 'deezer', 'usenet'],
      downloaderDisabledSources: ['soulseek'],
    } as never)
    const sources = (await h.workerDeps!.sources!()) as Array<{ id: string }>
    expect(sources.map((s) => s.id)).toEqual(['youtube', 'deezer'])

    // Same config: the instances (and their logins) are reused.
    h.made.length = 0
    await h.workerDeps!.sources!()
    expect(h.made).toEqual([])

    await updateSettings(db, {
      prowlarrUrl: 'http://p',
      prowlarrApiKey: 'k',
      sabnzbdUrl: 'http://s',
      sabnzbdApiKey: 'k',
    } as never)
    const next = (await h.workerDeps!.sources!()) as Array<{ id: string }>
    expect(next.map((s) => s.id)).toEqual(['youtube', 'deezer', 'usenet'])
  })

  it('tests every source and sums them up', async () => {
    await updateSettings(db, { deezerArl: 'arl' } as never)
    h.sourceTests.deezer.mockResolvedValue({ success: false, message: 'bad ARL' })
    h.sourceTests.youtube.mockResolvedValue({ success: true, message: 'ok' })
    expect(await svc.testSources()).toEqual({
      deezer: { success: false, message: 'bad ARL' },
      youtube: { success: true, message: 'ok' },
    })
    expect(await h.targetDeps!.testConnection!()).toEqual({
      success: true,
      message: '1 of 2 download sources working',
    })
  })
})

describe('Plex folder', () => {
  it('says once that YouTube wants a bot check, and that it works only after a download', async () => {
    await updateSettings(db, { youtubeEnabled: true } as never)
    for (const t of Object.values(h.sourceTests))
      t.mockResolvedValue({ success: true, message: '' })
    const alerts = vi.fn()
    const s = createDownloaderService({
      db,
      resyncPlaylist: resync,
      playlistsBusy: () => false,
      onSourceAlert: alerts,
    })
    const health = h.workerDeps!.sourceHealth as unknown as SourceHealth
    health.recordBotCheck('youtube', 'YouTube is asking for a bot check')
    await s.checkSources()
    await s.checkSources()
    expect(alerts).toHaveBeenCalledTimes(1)
    expect(alerts).toHaveBeenCalledWith({
      alert: expect.objectContaining({ source: 'youtube', kind: 'bot_check' }),
      status: 'down',
    })
    health.recordDownloaded('youtube')
    await s.checkSources()
    expect(alerts).toHaveBeenCalledTimes(2)
    expect(alerts).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'recovered' }))
    await s.stop()
  })

  it('says what is missing before Plex is connected', async () => {
    expect(await svc.plexFolder()).toMatchObject({
      plexPath: null,
      problem: 'Plex is not connected.',
    })
  })

  it('uses a manual path and finds the libraries that hold it', async () => {
    await updateSettings(db, {
      plexAdminUrl: 'http://plex',
      plexAdminToken: 't',
      plexMusicRootPath: '/data/music/',
    } as never)
    h.plex.getMusicSections.mockResolvedValue([
      { key: '4', title: 'Music', locations: ['/data/music'] },
      { key: '5', title: 'Audiobooks', locations: ['/data/books'] },
    ])
    expect(await svc.plexFolder()).toEqual({
      plexPath: '/data/music',
      sectionKeys: ['4'],
      sectionTitle: 'Music',
      source: 'manual',
    })
  })

  it('detects the folder, caches it, and asks Plex to scan imported albums', async () => {
    await updateSettings(db, { plexAdminUrl: 'http://plex', plexAdminToken: 't' } as never)
    h.plex.getMusicSections.mockResolvedValue([])
    h.detect.mockResolvedValue({ plexPath: '/data/music', sectionKey: '4', sectionTitle: 'Music' })
    h.plex.refreshSectionPath.mockResolvedValue(undefined)

    expect(await svc.plexFolder()).toMatchObject({ source: 'detected', sectionKeys: ['4'] })
    await svc.plexFolder()
    expect(h.detect).toHaveBeenCalledTimes(1)

    // Scans go out in batches, after a ping shows Plex is answering.
    vi.useFakeTimers()
    const ping = vi.fn(async (_url: string) => new Response('{}'))
    vi.stubGlobal('fetch', ping)
    await h.workerDeps!.onImported!(
      { playlistId: null } as never,
      ['/music/Blur/Parklife/01.flac', '/music/Blur/Parklife/02.flac'] as never,
    )
    expect(h.plex.refreshSectionPath).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SCAN_BATCH_MS)
    // The ping reads settings from the DB: real I/O, so wait for it.
    await vi.waitFor(() => expect(h.plex.refreshSectionPath).toHaveBeenCalledTimes(1))
    expect(String(ping.mock.calls[0]?.[0])).toBe('http://plex/identity')
    expect(h.plex.refreshSectionPath).toHaveBeenCalledWith('4', '/data/music/Blur/Parklife')
    vi.unstubAllGlobals()
  })

  it('explains a folder Plex does not list, and Plex errors', async () => {
    await updateSettings(db, { plexAdminUrl: 'http://plex', plexAdminToken: 't' } as never)
    h.plex.getMusicSections.mockResolvedValue([])
    h.detect.mockResolvedValue(null)
    expect((await svc.plexFolder(true)).problem).toMatch(/Couldn't find this folder/)
    h.plex.getMusicSections.mockRejectedValue(new Error('401'))
    expect((await svc.plexFolder(true)).problem).toBe('Plex: 401')
  })

  it('re-syncs a playlist once after a burst of imports', async () => {
    vi.useFakeTimers()
    await h.workerDeps!.onImported!({ playlistId: 7 } as never, [] as never)
    await h.workerDeps!.onImported!({ playlistId: 7 } as never, [] as never)
    await vi.advanceTimersByTimeAsync(RESYNC_SETTLE_MS)
    await vi.waitFor(() => expect(resync).toHaveBeenCalledTimes(1))
    expect(resync).toHaveBeenCalledWith(7)
  })

  it('holds new downloads while playlists are running', () => {
    expect(h.workerDeps!.hold!()).toBe(false)
    busy = true
    expect(h.workerDeps!.hold!()).toBe(true)
  })
})

describe('album requests', () => {
  it('plans a catalog album with its tracks', async () => {
    h.getAlbum.mockResolvedValue({
      album: {
        title: 'Parklife',
        artistName: 'Blur',
        kind: 'album',
        trackCount: 1,
        releaseDate: '1994-04-25',
      },
      tracks: [{ id: 't1', title: 'Girls & Boys', artistName: 'Blur', trackNumber: 1 }],
    })
    await h.targetDeps!.planCatalogAlbum!({
      catalogAlbumId: 'deezer:55',
      requestId: 3,
      requestedByUserId: userId,
    } as never)
    const [albumArg, ctx, tracks] = h.worker.planCatalogAlbum!.mock.calls[0]!
    expect(albumArg).toMatchObject({ provider: 'deezer', id: '55', title: 'Parklife' })
    expect(ctx).toMatchObject({ requestId: 3 })
    expect(tracks[0]).toMatchObject({ provider: 'deezer', title: 'Girls & Boys' })

    h.getAlbum.mockResolvedValue(null)
    expect(await h.targetDeps!.planCatalogAlbum!({ catalogAlbumId: 'apple:x' } as never)).toEqual({
      outcome: 'unknown',
    })
  })

  it('picks studio albums and EPs, or singles for an artist with nothing else', async () => {
    h.findArtistByName.mockResolvedValue({ id: 'apple:9' })
    h.getArtist.mockResolvedValue({
      albums: [
        { id: 'apple:1', title: 'Parklife', kind: 'album' },
        { id: 'apple:2', title: 'Live', kind: 'live' },
        { id: 'apple:3', title: 'Song 2', kind: 'single' },
      ],
    })
    expect(await h.targetDeps!.studioAlbums!({ name: 'Blur' } as never)).toEqual([
      { catalogAlbumId: 'apple:1', title: 'Parklife' },
    ])
    h.getArtist.mockResolvedValue({ albums: [{ id: 'apple:3', title: 'Song 2', kind: 'single' }] })
    expect(
      await h.targetDeps!.studioAlbums!({ name: 'Blur', catalogId: 'apple:9' } as never),
    ).toEqual([{ catalogAlbumId: 'apple:3', title: 'Song 2' }])
    h.findArtistByName.mockResolvedValue(null)
    expect(await h.targetDeps!.studioAlbums!({ name: 'Nobody' } as never)).toEqual([])
  })
})

describe('followed artists', () => {
  async function follow(mode: 'auto' | 'ask', name = 'Blur') {
    await followArtist(db, { name }, userId, { newReleases: mode })
    // Followed a week ago, never checked.
    await db
      .update(schema.followedArtists)
      .set({ followedAt: new Date(Date.now() - 7 * 86_400_000) })
  }

  it('queues new releases for an automatic follow', async () => {
    await follow('auto')
    h.artistAlbums.mockResolvedValue([
      album(),
      album({ id: '2', title: 'Parklife', releaseDate: '1994-04-25' }), // before the follow
      album({ id: '3', title: 'Tomorrow', releaseDate: '2999-01-01' }), // not out yet
      album({ id: '4', title: 'Covers', artistName: 'Someone Else' }),
    ])
    expect(await svc.checkFollowedArtists()).toBe(1)
    expect(h.worker.planCatalogAlbum).toHaveBeenCalledTimes(1)
    const [f] = await listFollowedArtists(db)
    expect(f?.lastCheckedAt).toBeInstanceOf(Date)

    // Checked today: not looked up again.
    expect(await svc.checkFollowedArtists()).toBe(0)
    expect(h.artistAlbums).toHaveBeenCalledTimes(1)
  })

  it('asks before downloading for an ask-first follow, once per album', async () => {
    await follow('ask')
    h.artistAlbums.mockResolvedValue([album({ coverUrl: 'https://img/d.jpg' })])
    expect(await svc.checkFollowedArtists()).toBe(0)
    expect(h.worker.planCatalogAlbum).not.toHaveBeenCalled()
    const reqs = await db.select().from(schema.requests)
    expect(reqs).toHaveLength(1)
    expect(reqs[0]).toMatchObject({
      status: 'pending',
      kind: 'album',
      catalogAlbumId: 'apple:1',
      albumTitle: 'The Ballad of Darren',
      requestedByUserId: userId,
    })

    await db.update(schema.followedArtists).set({ lastCheckedAt: null })
    await svc.checkFollowedArtists()
    expect(await db.select().from(schema.requests)).toHaveLength(1)
  })

  it('keeps going when one artist fails, and does nothing while switched off', async () => {
    await follow('auto', 'Blur')
    await follow('auto', 'Pulp')
    h.artistAlbums.mockImplementation(async (name: string) => {
      if (name === 'Blur') throw new Error('catalog down')
      return [album({ artistName: 'Pulp' })]
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await svc.checkFollowedArtists()).toBe(1)
    expect(warn).toHaveBeenCalled()

    await updateSettings(db, { downloaderEnabled: false } as never)
    await db.update(schema.followedArtists).set({ lastCheckedAt: null })
    expect(await svc.checkFollowedArtists()).toBe(0)
  })
})

describe('quality upgrades', () => {
  it('queues files below the preferred quality when upgrades are on', async () => {
    await upsertLibraryTrack(db, {
      path: '/music/Blur/a.mp3',
      artistName: 'Blur',
      title: 'a',
      matchKey: 'blur::a',
      qualityTier: 'standard',
    })
    await upsertLibraryTrack(db, {
      path: '/music/Blur/b.flac',
      artistName: 'Blur',
      title: 'b',
      matchKey: 'blur::b',
      qualityTier: 'lossless',
    })
    await updateSettings(db, { upgradesEnabled: false } as never)
    expect(await svc.planUpgrades()).toBe(0)

    await updateSettings(db, { upgradesEnabled: true } as never)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    // Its drive is offline: left for next time.
    present.mockResolvedValueOnce(false)
    expect(await svc.planUpgrades()).toBe(0)
    expect(await svc.planUpgrades()).toBe(1)
    expect(h.worker.planUpgrade).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/music/Blur/a.mp3', qualityTier: 'standard' }),
    )
    // Checked this week: not offered again.
    expect(await svc.planUpgrades()).toBe(0)
  })
})

describe('schedules', () => {
  it('runs the daily jobs a minute after boot and stops cleanly', async () => {
    await followArtist(db, { name: 'Blur' }, userId, { newReleases: 'auto' })
    h.artistAlbums.mockResolvedValue([])
    vi.useFakeTimers()
    svc.startSchedules()
    svc.startSchedules() // a second call is a no-op
    await vi.advanceTimersByTimeAsync(59_000)
    expect(h.artistAlbums).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(h.artistAlbums).toHaveBeenCalledTimes(1))
    const stopped = svc.stop()
    await vi.advanceTimersByTimeAsync(3_000)
    await stopped
    expect(h.worker.stop).toHaveBeenCalled()
  })
})
