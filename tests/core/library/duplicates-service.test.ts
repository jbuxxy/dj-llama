// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDuplicatesService,
  type DuplicatesDeps,
  TRASH_DIR,
} from '@/core/library/duplicates-service'
import type { Database } from '@/db'
import { upsertLibraryTrack } from '@/db/queries/downloads'
import * as schema from '@/db/schema'
import { startFakePlex } from '../../helpers/fake-plex'
import { makeTestDb } from '../../helpers/test-db'

// The test machine may have no ffmpeg; a file here plays when it says so.
vi.mock('@/core/acquire/import', async (orig) => ({
  ...(await orig<typeof import('@/core/acquire/import')>()),
  playsThrough: async (path: string) =>
    (await readFile(path, 'utf8')).startsWith('audio')
      ? { ok: true }
      : { ok: false, reason: 'broken' },
  writeWithTagsOf: async (from: string, _tags: string, _cover: string | null, dest: string) =>
    copyFile(from, dest),
}))

vi.mock('@/core/library/plex-cover', () => ({
  plexCover: async (q: { title: string; file: string }) => Buffer.from(`plex ${q.title} ${q.file}`),
}))
vi.mock('@/core/library/embedded-cover', () => ({
  embeddedCover: async (path: string) => (path.endsWith('no-art.mp3') ? null : Buffer.from(path)),
}))

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>
let plex: Awaited<ReturnType<typeof startFakePlex>>
let base: string
let audio: string
let root: string
let n = 0
const scan = vi.fn(async () => {})
const there = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  )

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
  plex = await startFakePlex()
  base = await mkdtemp(join(tmpdir(), 'dupes-'))
  audio = join(base, 'a.mp3')
  await writeFile(audio, 'audio')
})
afterAll(async () => {
  await close()
  await plex.close()
  await rm(base, { recursive: true, force: true })
})
beforeEach(async () => {
  root = join(base, `music${++n}`)
  plex.reset()
  scan.mockClear()
  await db.delete(schema.libraryTracks)
  await db.delete(schema.libraryTrash)
  await db.delete(schema.duplicateIgnores)
  await db.delete(schema.downloads)
  // An album with the song on it, plus the single.
  for (let i = 1; i <= 4; i++) await add(`Blur/Blur/0${i}.mp3`, `Track ${i}`, 'Blur')
  await add('Blur/Track 2 - Single/01.mp3', 'Track 2', 'Track 2 - Single')
  plex.tracks.set('album', { title: 'Track 2', file: '/plex/Blur/Blur/02.mp3' })
  plex.tracks.set('single', { title: 'Track 2', file: '/plex/Blur/Track 2 - Single/01.mp3' })
  plex.tracks.set('x', { title: 'Other', file: '/plex/x.mp3' })
  plex.tracks.set('y', { title: 'Another', file: '/plex/y.mp3' })
})

const albumFile = () => join(root, 'Blur/Blur/02.mp3')
const singleFile = () => join(root, 'Blur/Track 2 - Single/01.mp3')

async function add(rel: string, title: string, albumTitle: string) {
  const path = join(root, rel)
  await mkdir(dirname(path), { recursive: true })
  await copyFile(audio, path)
  await upsertLibraryTrack(db, {
    path,
    title,
    albumTitle,
    artistName: 'Blur',
    albumArtist: 'Blur',
    matchKey: `blur::${title.toLowerCase()}`,
    durationMs: 1000,
    qualityTier: 'standard',
  } as never)
}
const service = (over: Partial<DuplicatesDeps> = {}) =>
  createDuplicatesService({
    db,
    musicRoot: async () => root,
    plex: async () => ({ status: 'ok', plexPath: '/plex', sectionKeys: ['4'] }),
    accounts: async () => [{ name: 'jo', url: plex.url, token: 'secret' }],
    unlinkedUsers: async () => 2,
    exclusive: (fn) => fn(),
    scan,
    log: () => {},
    ...over,
  })
type Service = ReturnType<typeof service>

async function decision(s: Service) {
  const { items } = await s.list({ kind: 'leftovers', limit: 50, offset: 0 })
  expect(items).toHaveLength(1)
  return { setId: items[0]!.id, masterId: items[0]!.masterId, removeIds: items[0]!.removeIds }
}
async function run(s: Service, allowUnreadable = false) {
  await s.resolve([await decision(s)], allowUnreadable)
  await vi.waitFor(() => expect(s.job().running).toBe(false), { timeout: 10_000 })
  return s.job()
}

describe('duplicates service', () => {
  it('previews without changing anything', async () => {
    plex.setPlaylist('p1', 'Mix', ['x', 'single', 'y'])
    const s = service()
    const p = await s.preview([await decision(s)])
    expect(p.items[0]?.master.path).toBe(albumFile())
    expect(p.items[0]?.removed.map((c) => c.path)).toEqual([singleFile()])
    expect(p.playlists).toEqual([{ user: 'jo', title: 'Mix', songs: 1 }])
    expect(p.unlinkedUsers).toBe(2)
    expect(plex.state.writes).toEqual([])
    expect(await there(singleFile())).toBe(true)
  })

  it('switches playlists in place, trashes the single, and restores it', async () => {
    plex.setPlaylist('p1', 'Mix', ['x', 'single', 'y'])
    plex.setPlaylist('p2', 'Has both', ['album', 'x', 'single'])
    plex.setPlaylist('p3', 'Unrelated', ['x', 'y'])
    const s = service()
    expect((await run(s)).results).toMatchObject([{ ok: true, removed: 1 }])
    expect(plex.order('p1')).toEqual(['x', 'album', 'y'])
    expect(plex.order('p2')).toEqual(['album', 'x'])
    expect(plex.state.writes.some((w) => w.includes('p3'))).toBe(false)
    expect(await there(singleFile())).toBe(false)
    expect(await there(albumFile())).toBe(true)
    expect(await readdir(join(root, TRASH_DIR))).toHaveLength(1)
    expect(await db.select().from(schema.libraryTracks)).toHaveLength(4)
    expect(scan).toHaveBeenCalled()

    const [entry] = await s.trash()
    const days = (entry!.purgeAt.getTime() - entry!.trashedAt.getTime()) / 86_400_000
    expect(days).toBe(30)
    expect(await s.purgeExpired()).toBe(0)
    await s.restore(entry!.id)
    expect(await there(singleFile())).toBe(true)
    expect(await s.trash()).toEqual([])
    expect(await db.select().from(schema.libraryTracks)).toHaveLength(5)
  })

  it.each([
    ['the order cannot be kept', 'failMove'],
    ['the master was not added', 'ignoreAdd'],
  ] as const)('leaves files and the playlist alone when %s', async (_why, flag) => {
    plex.setPlaylist('p1', 'Mix', ['x', 'single', 'y'])
    plex.state[flag] = true
    const job = await run(service())
    expect(job.results[0]).toMatchObject({ ok: false, removed: 0 })
    expect(job.results[0]?.error).toContain('Mix')
    expect(plex.order('p1')).toEqual(['x', 'single', 'y'])
    expect(await there(singleFile())).toBe(true)
  })

  it('stops when playlists cannot be read, unless told to go ahead', async () => {
    plex.setPlaylist('p1', 'Mix', ['single'])
    plex.state.failRead = true
    const s = service()
    expect((await run(s)).error).toContain('jo')
    expect(await there(singleFile())).toBe(true)
    expect((await run(s, true)).results[0]?.ok).toBe(true)
  })

  it('stops when Plex does not know the master or the folders do not line up', async () => {
    plex.setPlaylist('p1', 'Mix', ['single'])
    plex.tracks.delete('album')
    expect((await run(service())).results[0]?.ok).toBe(false)
    const s = service({ plex: async () => ({ status: 'unmapped', problem: 'No match.' }) })
    expect((await run(s)).error).toContain('No match.')
    expect(await there(singleFile())).toBe(true)
  })

  it('keeps the copy Plex lists when two files differ only in extension', async () => {
    await db.delete(schema.libraryTracks)
    await add('Blur/Song/01.m4a', 'Song', 'Song')
    await add('Blur/Song/01.mp3', 'Song', 'Song')
    plex.tracks.set('listed', { title: 'Song', file: '/plex/Blur/Song/01.mp3' })
    plex.setPlaylist('p1', 'Mix', ['x', 'listed'])
    const s = service()
    await vi.waitFor(async () =>
      expect((await s.list({ kind: 'leftovers', limit: 5, offset: 0 })).playlistsReady).toBe(true),
    )
    const set = (await s.list({ kind: 'leftovers', limit: 5, offset: 0 })).items[0]!
    const mp3 = set.copies.find((c) => c.path.endsWith('.mp3'))!
    const m4a = set.copies.find((c) => c.path.endsWith('.m4a'))!
    expect([set.masterId, set.removeIds]).toEqual([mp3.id, [m4a.id]])

    // Choosing the other one says why it can't be done, and changes nothing.
    await s.resolve([{ setId: set.id, masterId: m4a.id, removeIds: [mp3.id] }], false)
    await vi.waitFor(() => expect(s.job().running).toBe(false), { timeout: 10_000 })
    expect(s.job().results[0]?.error).toMatch(/Choose the other copy as master/)
    expect(await there(mp3.path)).toBe(true)
  })

  it('refuses a broken master and a file that is being upgraded', async () => {
    await writeFile(albumFile(), 'not audio')
    await writeFile(singleFile(), 'not audio')
    expect((await run(service())).results[0]?.ok).toBe(false)
    await copyFile(audio, albumFile())
    await copyFile(audio, singleFile())
    await db.insert(schema.downloads).values({
      kind: 'track',
      artistName: 'Blur',
      title: 'Track 2',
      status: 'downloading',
      replacesPath: singleFile(),
    } as never)
    expect((await run(service())).results[0]?.error).toContain('downloading')
    expect(await there(singleFile())).toBe(true)
  })

  it('rejects a stale set, and a master that would be removed', async () => {
    const s = service()
    const d = await decision(s)
    await expect(s.resolve([{ ...d, setId: '0'.repeat(20) }], false)).rejects.toThrow('changed')
    await expect(s.resolve([{ ...d, removeIds: [d.masterId] }], false)).rejects.toThrow('master')
    expect(s.job().running).toBe(false)
  })

  it("reads covers only from the library's own files", async () => {
    const s = service()
    const { items } = await s.list({ kind: 'leftovers', limit: 50, offset: 0 })
    expect(String(await s.cover(items[0]!.masterId))).toBe(albumFile())
    expect(await s.cover(999_999)).toBeNull()
    const elsewhere = service({ musicRoot: async () => '/somewhere/else' })
    expect(await elsewhere.cover(items[0]!.masterId)).toBeNull()
  })

  it('borrows the cover of another song on the album when its own file has none', async () => {
    await add('Blur/Blur/00 no-art.mp3', 'Bare', 'Blur')
    await add('Blur/Mixed/a no-art.mp3', 'Loose', 'Loose')
    await add('Blur/Mixed/b.mp3', 'Other', 'Another album')
    const rows = await db.select().from(schema.libraryTracks)
    const id = (title: string) => rows.find((r) => r.title === title)!.id
    expect(String(await service().cover(id('Bare')))).toBe(join(root, 'Blur/Blur/01.mp3'))
    expect(await service().cover(id('Loose'))).toBeNull()
  })

  it("uses Plex's artwork when no file on the album has a cover", async () => {
    await add('Blur/Mixed/a no-art.mp3', 'Loose', 'Loose')
    const rows = await db.select().from(schema.libraryTracks)
    const id = rows.find((r) => r.title === 'Loose')!.id
    const plexServer = async () => ({ url: plex.url, token: 'secret' })
    expect(String(await service({ plexServer }).cover(id))).toBe(
      'plex Loose /plex/Blur/Mixed/a no-art.mp3',
    )
    const unmapped = service({
      plexServer,
      plex: async () => ({ status: 'unmapped', problem: 'x' }),
    })
    expect(await unmapped.cover(id)).toBeNull()
  })

  const setSingle = (over: Record<string, unknown>) =>
    db.update(schema.libraryTracks).set(over).where(eq(schema.libraryTracks.path, singleFile()))
  const albumRow = async () =>
    (await db.select().from(schema.libraryTracks)).find(
      (r) => r.albumTitle === 'Blur' && r.title === 'Track 2',
    )

  it("puts a better single in the album copy's place, and restoring swaps them back", async () => {
    await writeFile(singleFile(), 'audio, but better')
    await setSingle({ qualityTier: 'high', bitrateKbps: 320 })
    plex.setPlaylist('p1', 'Mix', ['x', 'single', 'y'])
    const s = service()
    const p = await s.preview([await decision(s)])
    expect(p.items[0]).toMatchObject({ lowerQuality: false, swapFrom: { path: singleFile() } })
    expect((await run(s)).results).toMatchObject([{ ok: true, removed: 1 }])
    expect(await readFile(albumFile(), 'utf8')).toBe('audio, but better')
    expect(await there(singleFile())).toBe(false)
    expect(plex.order('p1')).toEqual(['x', 'album', 'y'])
    expect(await albumRow()).toMatchObject({
      path: albumFile(),
      qualityTier: 'high',
      bitrateKbps: 320,
    })
    const trash = await s.trash()
    expect(trash.map((t) => t.originalPath).sort()).toEqual([albumFile(), singleFile()].sort())
    await s.restore(trash.find((t) => t.originalPath === albumFile())!.id)
    expect(await readFile(albumFile(), 'utf8')).toBe('audio')
    expect((await albumRow())?.qualityTier).toBe('standard')
    // The better copy is in the trash now, not lost.
    expect((await s.trash()).filter((t) => t.originalPath === albumFile())).toHaveLength(1)
    expect((await readdir(join(root, TRASH_DIR))).filter((f) => f.startsWith('swap'))).toEqual([])
  })

  it('replaces a damaged album copy with a healthy single', async () => {
    await writeFile(albumFile(), 'broken')
    expect((await run(service())).results[0]).toMatchObject({ ok: true, removed: 1 })
    expect(await readFile(albumFile(), 'utf8')).toBe('audio')
    expect(await there(singleFile())).toBe(false)
  })

  it('keeps a good album copy when the better single is damaged', async () => {
    await writeFile(singleFile(), 'broken')
    await setSingle({ qualityTier: 'high' })
    expect((await run(service())).results[0]?.ok).toBe(true)
    expect(await readFile(albumFile(), 'utf8')).toBe('audio')
    expect((await albumRow())?.qualityTier).toBe('standard')
  })

  it('changes the file type only when no playlist has the song', async () => {
    await rm(singleFile())
    await db.delete(schema.libraryTracks).where(eq(schema.libraryTracks.path, singleFile()))
    await add('Blur/Track 2 - Single/01.flac', 'Track 2', 'Track 2 - Single')
    const flac = join(root, 'Blur/Track 2 - Single/01.flac')
    await db
      .update(schema.libraryTracks)
      .set({ qualityTier: 'lossless' })
      .where(eq(schema.libraryTracks.path, flac))
    plex.setPlaylist('p1', 'Mix', ['x', 'album'])
    const job = await run(service())
    expect(job.results[0]?.error).toContain('different file type')
    expect(await there(flac)).toBe(true)
    plex.setPlaylist('p1', 'Mix', ['x'])
    expect((await run(service())).results[0]?.ok).toBe(true)
    expect((await albumRow())?.path).toBe(join(root, 'Blur/Blur/02.flac'))
    expect(await there(albumFile())).toBe(false)
  })

  it('lists songs with something marked before ones that need a decision', async () => {
    await add('Abba/Album/01.mp3', 'Aaa', 'Album')
    await add('Abba/Aaa/01.mp3', 'Aaa', 'Aaa')
    const better = await db.select().from(schema.libraryTracks)
    const id = better.find((r) => r.path.endsWith('Abba/Aaa/01.mp3'))!.id
    await db
      .update(schema.libraryTracks)
      .set({ isrc: 'GBAYE9700001' })
      .where(eq(schema.libraryTracks.id, id))
    await db
      .update(schema.libraryTracks)
      .set({ isrc: 'GBAYE9700002' })
      .where(eq(schema.libraryTracks.path, join(root, 'Abba/Album/01.mp3')))
    const { items } = await service().list({ kind: 'leftovers', limit: 50, offset: 0 })
    const marked = items.map((s) => s.removeIds.length > 0)
    expect(marked).toContain(false)
    expect(marked).toEqual([...marked].sort((a, b) => Number(b) - Number(a)))
    expect(marked[0]).toBe(true)
  })

  it('ignores a set until another copy turns up, or it is undone', async () => {
    const s = service()
    await s.ignore((await decision(s)).setId)
    const open = async () => (await s.list({ kind: 'leftovers', limit: 50, offset: 0 })).total
    expect(await open()).toBe(0)
    await add('Blur/Promo/01.mp3', 'Track 2', 'Promo')
    expect(await open()).toBe(1)
    await db.delete(schema.libraryTracks)
    await s.unignore((await s.ignored())[0]!.id)
    expect(await s.ignored()).toEqual([])
  })

  it('purges only what is due, and only inside the trash folder', async () => {
    const s = service()
    await run(s)
    const outside = albumFile()
    await db.insert(schema.libraryTrash).values({
      originalPath: 'x',
      trashPath: outside,
      track: {},
      masterPath: 'y',
      purgeAt: new Date(0),
    })
    expect(await s.purgeExpired(new Date(Date.now() + 31 * 86_400_000))).toBe(1)
    expect(await readdir(join(root, TRASH_DIR))).toEqual([])
    expect(await there(outside)).toBe(true)
  })

  it('leaves everything alone while a copy, or the trash, is out of reach', async () => {
    const s = service()
    await rename(singleFile(), `${singleFile()}.away`)
    await run(s)
    expect(s.job().results[0]).toMatchObject({ ok: false, removed: 0 })
    expect(s.job().results[0]?.error).toContain('Is a drive offline?')
    expect(await db.select().from(schema.libraryTrash)).toEqual([])
    await rename(`${singleFile()}.away`, singleFile())

    await run(s)
    const [entry] = await db.select().from(schema.libraryTrash)
    await rename(entry!.trashPath, `${entry!.trashPath}.away`)
    const later = new Date(Date.now() + 31 * 86_400_000)
    expect(await s.purgeExpired(later)).toBe(0)
    await rename(`${entry!.trashPath}.away`, entry!.trashPath)
    expect(await s.purgeExpired(later)).toBe(1)
  })

  it('will not restore over another file', async () => {
    const s = service()
    await run(s)
    await add('Blur/Track 2 - Single/01.mp3', 'Track 2', 'Track 2 - Single')
    await expect(s.restore((await s.trash())[0]!.id)).rejects.toThrow('in its place')
  })

  describe('deleting songs', () => {
    const ids = async (path: string) =>
      (await db.select().from(schema.libraryTracks).where(eq(schema.libraryTracks.path, path))).map(
        (r) => r.id,
      )
    const deleted = () => db.select().from(schema.unmonitoredSongs)
    beforeEach(async () => {
      await db.delete(schema.unmonitoredSongs)
    })

    it('trashes the file and remembers not to fetch it, until it is restored', async () => {
      const s = service()
      expect(await s.remove(await ids(albumFile()))).toEqual({ removed: 1, failed: [] })
      expect(await there(albumFile())).toBe(false)
      expect(await ids(albumFile())).toEqual([])
      expect(await deleted()).toMatchObject([{ title: 'Track 2', albumTitle: 'Blur' }])
      expect(scan).toHaveBeenCalled()

      const [entry] = await s.trash()
      await s.restore(entry!.id)
      expect(await there(albumFile())).toBe(true)
      expect(await deleted()).toEqual([])
    })

    it('only takes a missing song off the list', async () => {
      await rm(albumFile())
      const s = service()
      expect(await s.remove(await ids(albumFile()))).toEqual({ removed: 1, failed: [] })
      expect(await s.trash()).toEqual([])
      expect(await deleted()).toHaveLength(1)
    })

    it('deletes nothing when the music folder is unreachable or a file is outside it', async () => {
      const [id] = await ids(albumFile())
      const elsewhere = service({ musicRoot: async () => join(base, 'nowhere') })
      await expect(elsewhere.remove([id!])).rejects.toThrow("can't be read")
      const other = service({ musicRoot: async () => base.replace(/[^/]+$/, 'x') })
      await expect(other.remove([id!])).rejects.toThrow()
      expect(await there(albumFile())).toBe(true)
      expect(await deleted()).toEqual([])
    })
  })
})
