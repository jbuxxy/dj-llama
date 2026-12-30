// @vitest-environment node
import { chmod, mkdir, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import * as schema from '@/db/schema'
import { makeTestDb } from '../../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

// ffprobe is faked: a file named "*bad*" is unreadable; others read their
// title from the name.
const probe = vi.hoisted(() => vi.fn())
vi.mock('@/core/acquire/import', async (orig) => ({
  ...(await orig<typeof import('@/core/acquire/import')>()),
  probe,
}))

const { createLibraryScanner } = await import('@/core/library/scan')

let db: Database
let close: () => Promise<void>
let root: string

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())

beforeEach(async () => {
  await db.delete(schema.libraryTracks)
  root = await mkdtemp(join(tmpdir(), 'scan-'))
  probe.mockReset().mockImplementation(async (path: string) => {
    if (path.includes('bad')) throw new Error('Invalid data')
    return {
      codec: 'flac',
      bitDepth: 16,
      durationMs: 200_000,
      tags: {
        title: path
          .split('/')
          .pop()
          ?.replace(/\.\w+$/, ''),
        artist: 'Blur',
        isrc: 'gb1',
      },
    }
  })
})

async function file(rel: string) {
  const p = join(root, rel)
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, 'x')
  return p
}

describe('library scanner', () => {
  it('reads new files, skips unchanged ones, and drops files that are gone', async () => {
    const a = await file('Blur/(1994) Parklife/01 Girls & Boys.flac')
    await file('Blur/(1994) Parklife/02 Tracy Jacks.flac')
    await file('Blur/(1994) Parklife/cover.jpg')
    await file('Blur/.hidden/03 Secret.flac')
    await file('Blur/bad.flac')
    const logs: string[] = []
    const scanner = createLibraryScanner({ db, log: (m) => logs.push(m) })

    const first = await scanner.scan(`${root}/`)
    expect(first).toMatchObject({ files: 3, read: 2, failed: 1, removed: 0 })
    const rows = await db.select().from(schema.libraryTracks)
    expect(rows.map((r) => r.title).sort()).toEqual(['01 Girls & Boys', '02 Tracy Jacks'])
    expect(rows[0]).toMatchObject({
      artistName: 'Blur',
      isrc: 'GB1',
      qualityTier: 'lossless',
      source: 'scan',
    })
    expect(logs.some((l) => l.includes('could not read'))).toBe(true)

    // Nothing changed: only the unreadable file is tried again.
    probe.mockClear()
    expect(await scanner.scan(root)).toMatchObject({ read: 0, failed: 1 })
    expect(probe).toHaveBeenCalledTimes(1)

    // A touched file is read again; one that's gone is marked missing.
    await utimes(a, new Date(), new Date(Date.now() + 60_000))
    await unlink(join(root, 'Blur/(1994) Parklife/02 Tracy Jacks.flac'))
    expect(await scanner.scan(root)).toMatchObject({
      files: 2,
      read: 1,
      removed: 0,
      missing: 1,
    })
    expect((await scanner.scan(root)).missing).toBe(0)

    await rm(root, { recursive: true, force: true })
  })

  it.skipIf(process.getuid?.() === 0)('keeps songs it could not look at', async () => {
    await file('Blur/(1994) Parklife/01 Girls & Boys.flac')
    await file('Pulp/(1995) Different Class/01 Mis-Shapes.flac')
    const logs: string[] = []
    const scanner = createLibraryScanner({ db, log: (m) => logs.push(m) })
    await scanner.scan(root)

    await chmod(join(root, 'Pulp'), 0o000)
    expect(await scanner.scan(root)).toMatchObject({ files: 1, removed: 0, missing: 0 })
    expect(logs.some((l) => l.includes('could not read 1 folder'))).toBe(true)
    await chmod(join(root, 'Pulp'), 0o755)

    // The whole folder unreachable is an error, not an empty library.
    await rm(root, { recursive: true, force: true })
    await expect(scanner.scan(root)).rejects.toThrow("Can't read the music folder")
    expect(await db.select().from(schema.libraryTracks)).toHaveLength(2)
  })

  describe('a file that is gone', () => {
    const rows = () => db.select().from(schema.libraryTracks).orderBy(schema.libraryTracks.path)
    const deleted = () => db.select().from(schema.unmonitoredSongs)
    let inPlex: string[] | null = []
    const plexFiles = vi.fn(async () => inPlex)
    const scanner = () => createLibraryScanner({ db, plexFiles, log: () => {} })
    let songs: string[] = []

    beforeEach(async () => {
      await db.delete(schema.unmonitoredSongs)
      plexFiles.mockClear()
      songs = []
      for (let i = 1; i <= 12; i++) songs.push(await file(`A/(2000) B/${i} Song.flac`))
      inPlex = [...songs]
      await scanner().scan(root)
      expect(plexFiles).not.toHaveBeenCalled()
    })
    afterEach(() => rm(root, { recursive: true, force: true }))

    it('is missing while Plex still has a record of it, and clears when it returns', async () => {
      await unlink(songs[0] as string)
      expect(await scanner().scan(root)).toMatchObject({ removed: 0, missing: 1 })
      expect((await rows()).filter((r) => r.missingSince).map((r) => r.path)).toEqual([songs[0]])
      expect(await deleted()).toEqual([])

      await file('A/(2000) B/1 Song.flac')
      expect(await scanner().scan(root)).toMatchObject({ missing: 0 })
      expect((await rows()).every((r) => r.missingSince === null)).toBe(true)
      expect(await rows()).toHaveLength(12)
    })

    it('is removed, and not wanted any more, once Plex has no record of it', async () => {
      await unlink(songs[0] as string)
      inPlex = songs.slice(1)
      expect(await scanner().scan(root)).toMatchObject({ removed: 1 })
      expect(await rows()).toHaveLength(11)
      expect(await deleted()).toMatchObject([{ path: songs[0], title: '1 Song', reason: 'plex' }])

      // Put back by hand: wanted again.
      await file('A/(2000) B/1 Song.flac')
      await scanner().scan(root)
      expect(await rows()).toHaveLength(12)
      expect(await deleted()).toEqual([])
    })

    it('stays when Plex lists the same song under another file type', async () => {
      await unlink(songs[0] as string)
      inPlex = [...songs.slice(1), (songs[0] as string).replace('.flac', '.mp3')]
      expect(await scanner().scan(root)).toMatchObject({ removed: 0, missing: 1 })
    })

    it('stays when Plex cannot be asked or does not list the rest of the library', async () => {
      await unlink(songs[0] as string)
      inPlex = null
      expect(await scanner().scan(root)).toMatchObject({ removed: 0 })
      inPlex = songs.slice(1, 6)
      expect(await scanner().scan(root)).toMatchObject({ removed: 0 })
      inPlex = []
      expect(await scanner().scan(root)).toMatchObject({ removed: 0 })
      plexFiles.mockRejectedValueOnce(new Error('offline'))
      expect(await scanner().scan(root)).toMatchObject({ removed: 0 })
      expect(await rows()).toHaveLength(12)
      expect(await deleted()).toEqual([])
    })

    it('never counts as deleted when the whole folder looks empty', async () => {
      await rm(join(root, 'A'), { recursive: true })
      inPlex = []
      expect(await scanner().scan(root)).toMatchObject({ files: 0, removed: 0, missing: 12 })
      expect(plexFiles).not.toHaveBeenCalled()
      expect(await rows()).toHaveLength(12)
    })

    it('is dropped quietly when it was only renamed', async () => {
      probe.mockImplementation(async () => ({
        codec: 'mp3',
        durationMs: 200_000,
        tags: { title: '1 Song', artist: 'Blur' },
      }))
      await unlink(songs[0] as string)
      await file('A/(2000) B/01 - renamed.mp3')
      expect(await scanner().scan(root)).toMatchObject({ removed: 1, missing: 0 })
      expect(await rows()).toHaveLength(12)
      expect(await deleted()).toEqual([])
    })
  })

  it('never takes a large part of the library vanishing for songs someone deleted', async () => {
    for (let i = 0; i < 120; i++) await file(`A/(2000) B/${i} Song.flac`)
    await file('C/(2000) D/01 Other.flac')
    const plexFiles = vi.fn(async () => [join(root, 'C/(2000) D/01 Other.flac')])
    const scanner = createLibraryScanner({ db, plexFiles, log: () => {} })
    await scanner.scan(root)
    await rm(join(root, 'A'), { recursive: true })
    expect(await scanner.scan(root)).toMatchObject({ files: 1, removed: 0, missing: 120 })
    expect(plexFiles).not.toHaveBeenCalled()
    await rm(root, { recursive: true, force: true })
  })

  it('shares one scan between concurrent callers', async () => {
    await file('A/(2000) B/01 C.flac')
    const scanner = createLibraryScanner({ db, log: () => {} })
    const p1 = scanner.scan(root)
    expect(scanner.isScanning()).toBe(true)
    const p2 = scanner.scan(root)
    expect(p1).toBe(p2)
    await p1
    expect(scanner.isScanning()).toBe(false)
    await rm(root, { recursive: true, force: true })
  })
})
