// @vitest-environment node
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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

    // A touched file is read again; a deleted one is removed.
    await utimes(a, new Date(), new Date(Date.now() + 60_000))
    await unlink(join(root, 'Blur/(1994) Parklife/02 Tracy Jacks.flac'))
    expect(await scanner.scan(root)).toMatchObject({ files: 2, read: 1, removed: 1 })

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
