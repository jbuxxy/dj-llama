// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSlskdSource } from '@/core/acquire/sources/slskd'

// A fake slskd: routes keyed "METHOD /path" (search ids are random, so the
// search routes match by prefix).
type Route = (body: unknown) => unknown
let routes: Record<string, Route>
let seen: string[]
let dir: string

const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
  const path = decodeURIComponent(new URL(url).pathname).replace('/api/v0', '')
  const method = init?.method ?? 'GET'
  const key = `${method} ${path.replace(/\/searches\/[0-9a-f-]{36}/, '/searches/:id')}`
  seen.push(key)
  const route = routes[key]
  if (!route) return new Response('', { status: 404 })
  const out = route(init?.body ? JSON.parse(String(init.body)) : undefined)
  if (out instanceof Response) return out
  return new Response(out === undefined ? '' : JSON.stringify(out))
}) as unknown as typeof fetch

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slskd-'))
  routes = {}
  seen = []
  vi.useFakeTimers()
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const source = () =>
  createSlskdSource({ baseUrl: 'http://slskd/', apiKey: 'k', downloadsDir: dir, fetchImpl })

async function run<T>(p: Promise<T>, steps = 40): Promise<T> {
  let settled = false
  const done = p.finally(() => {
    settled = true
  })
  done.catch(() => {})
  for (let i = 0; i < steps && !settled; i++) await vi.advanceTimersByTimeAsync(2_000)
  return done
}

const peer = (files: Array<Record<string, unknown>>) => ({
  username: 'peer1',
  hasFreeUploadSlot: true,
  uploadSpeed: 1e6,
  queueLength: 0,
  files,
})

describe('Soulseek search', () => {
  it('searches, waits for the search to finish, and cleans it up', async () => {
    let polls = 0
    routes['POST /searches'] = () => undefined
    routes['GET /searches/:id'] = () => ({ isComplete: ++polls >= 2, state: 'InProgress' })
    routes['GET /searches/:id/responses'] = () => [
      peer([
        { filename: '@@x\\Music\\Blur\\Parklife\\01 - Girls & Boys.flac', size: 1, length: 290 },
        { filename: '@@x\\Music\\Blur\\Parklife\\02 - Tracy Jacks.flac', size: 1, length: 260 },
      ]),
    ]
    routes['DELETE /searches/:id'] = () => undefined

    const hits = await run(
      source().search({
        kind: 'track',
        artistName: 'Blur',
        title: 'Girls & Boys',
        durationMs: 290_000,
      } as never),
    )
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ source: 'soulseek', tier: 'lossless' })
    expect(polls).toBe(2)
    expect(seen).toContain('DELETE /searches/:id')

    const albums = await run(
      source().search({ kind: 'album', artistName: 'Blur', title: 'Parklife' } as never),
    )
    expect(albums[0]?.label).toBe('Soulseek peer1: Parklife (2 files)')
    expect(await source().deliverable()).toHaveLength(4)
  })

  it('reports a search the Soulseek network errored', async () => {
    routes['POST /searches'] = () => undefined
    routes['GET /searches/:id'] = () => ({ state: 'Completed, Errored' })
    routes['GET /searches/:id/responses'] = () => []
    await expect(
      run(source().search({ kind: 'track', artistName: 'A', title: 'B' } as never)),
    ).rejects.toThrow('Soulseek search failed (Errored)')
  })

  it('turns an HTTP error into a message', async () => {
    routes['POST /searches'] = () => new Response('', { status: 401 })
    await expect(
      source().search({ kind: 'track', artistName: 'A', title: 'B' } as never),
    ).rejects.toThrow('slskd /searches: HTTP 401')
  })
})

describe('Soulseek download', () => {
  const candidate = {
    source: 'soulseek' as const,
    tier: 'lossless' as const,
    label: '',
    ref: {
      username: 'peer 1',
      files: [{ filename: '@@x\\Music\\Blur\\Parklife\\01 - Girls & Boys.flac', size: 10 }],
    },
  }

  it('queues the files, follows progress, and finds them on disk', async () => {
    await mkdir(join(dir, 'Parklife'))
    await writeFile(join(dir, 'Parklife', '01 - Girls & Boys.flac'), 'x')
    let polls = 0
    routes['POST /transfers/downloads/peer 1'] = () => undefined
    routes['GET /transfers/downloads/peer 1'] = () => ({
      directories: [
        {
          files: [
            {
              filename: candidate.ref.files[0]?.filename,
              state: ++polls < 2 ? 'InProgress' : 'Completed, Succeeded',
              percentComplete: polls < 2 ? 50 : 100,
              bytesTransferred: polls * 5,
            },
          ],
        },
      ],
    })
    const progress: number[] = []
    const files = await run(source().download(candidate, dir, (p) => progress.push(p)))
    expect(files).toEqual([{ path: join(dir, 'Parklife', '01 - Girls & Boys.flac') }])
    expect(progress).toEqual([50, 99, 100])
  })

  it('reports a rejected transfer and a file missing on disk', async () => {
    routes['POST /transfers/downloads/peer 1'] = () => undefined
    routes['GET /transfers/downloads/peer 1'] = () => ({
      directories: [
        { files: [{ filename: candidate.ref.files[0]?.filename, state: 'Completed, Rejected' }] },
      ],
    })
    await expect(run(source().download(candidate, dir))).rejects.toThrow(
      'Soulseek transfer rejected',
    )
    routes['GET /transfers/downloads/peer 1'] = () => ({
      directories: [
        { files: [{ filename: candidate.ref.files[0]?.filename, state: 'Completed, Succeeded' }] },
      ],
    })
    await expect(run(source().download(candidate, dir))).rejects.toThrow(
      /not found where expected: 01 - Girls & Boys.flac/,
    )
  })

  it('gives up on a transfer that stops moving', async () => {
    routes['POST /transfers/downloads/peer 1'] = () => undefined
    routes['GET /transfers/downloads/peer 1'] = () => ({
      directories: [
        {
          files: [
            {
              filename: candidate.ref.files[0]?.filename,
              state: 'InProgress',
              bytesTransferred: 3,
            },
          ],
        },
      ],
    })
    await expect(run(source().download(candidate, dir), 200)).rejects.toThrow(
      'Soulseek transfer stalled',
    )
  })
})

describe('Soulseek connection test', () => {
  it('passes only while slskd is connected to the network', async () => {
    routes['GET /application'] = () => ({
      server: { state: 'Connected, LoggedIn' },
      version: { current: '0.22.1' },
    })
    expect(await source().testConnection()).toEqual({
      success: true,
      message: 'slskd 0.22.1 -- Soulseek Connected, LoggedIn',
    })
    routes['GET /application'] = () => ({ server: { state: 'Disconnected' } })
    expect((await source().testConnection()).success).toBe(false)
    routes['GET /application'] = () => new Response('', { status: 500 })
    expect(await source().testConnection()).toEqual({
      success: false,
      message: 'slskd /application: HTTP 500',
    })
  })
})
