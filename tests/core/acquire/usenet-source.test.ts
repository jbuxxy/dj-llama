// @vitest-environment node
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsenetSource } from '@/core/acquire/sources/usenet'

// A fake Prowlarr + SABnzbd behind fetch. `sab` answers by `mode`.
type Handler = (params: URLSearchParams) => unknown
let sab: Record<string, Handler>
let prowlarr: Record<string, () => Response>
let calls: string[]
let dir: string

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    ...init,
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usenet-'))
  calls = []
  sab = {}
  prowlarr = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input)
      if (url.host === 'sab') {
        const mode = url.searchParams.get('mode') ?? ''
        calls.push(`${mode}:${url.searchParams.get('name') ?? ''}`)
        const out = sab[mode]?.(url.searchParams) ?? {}
        return out instanceof Response ? out : json(out)
      }
      return prowlarr[url.pathname]?.() ?? new Response('nope', { status: 404 })
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const source = (over: Partial<Parameters<typeof createUsenetSource>[0]> = {}) =>
  createUsenetSource({
    prowlarrUrl: 'http://prowlarr/',
    prowlarrApiKey: 'pk',
    sabnzbdUrl: 'http://sab/',
    sabnzbdApiKey: 'sk',
    category: 'djllama',
    ...over,
  })

const candidate = {
  source: 'usenet' as const,
  tier: 'lossless' as const,
  label: '',
  ref: { downloadUrl: 'http://prowlarr/dl/1', title: 'Blur-Parklife-WEB-FLAC-1994' },
}

/** Runs a download while stepping fake time through SABnzbd's polling. */
async function run<T>(p: Promise<T>): Promise<T> {
  let settled = false
  const done = p.finally(() => {
    settled = true
  })
  done.catch(() => {})
  for (let i = 0; i < 50 && !settled; i++) await vi.advanceTimersByTimeAsync(5_000)
  return done
}

describe('Usenet search', () => {
  it('searches Prowlarr for albums and keeps the matching releases', async () => {
    prowlarr['/api/v1/search'] = () =>
      json([
        {
          guid: 'g1',
          title: 'Blur-Parklife-WEB-FLAC-1994',
          protocol: 'usenet',
          downloadUrl: 'http://x/1',
          size: 400e6,
        },
        { guid: 'g2', title: 'Oasis-Definitely Maybe-FLAC', protocol: 'usenet', downloadUrl: 'x' },
      ])
    const hits = await source().search({
      kind: 'album',
      artistName: 'Blur',
      title: 'Parklife',
    } as never)
    expect(hits.map((h) => h.ref.guid)).toEqual(['g1'])
    expect(hits[0]?.tier).toBe('lossless')
    expect(await source().deliverable()).toEqual(['standard', 'high', 'lossless', 'hires'])
  })

  it("explains Prowlarr's allowed-hosts rejection and other errors", async () => {
    prowlarr['/api/v1/search'] = () =>
      new Response('<html>', { status: 400, headers: { 'content-type': 'text/html' } })
    await expect(
      source().search({ kind: 'album', artistName: 'Blur', title: 'Parklife' } as never),
    ).rejects.toThrow(/Allowed Hosts/)
    prowlarr['/api/v1/search'] = () => new Response('', { status: 500 })
    await expect(
      source().search({ kind: 'album', artistName: 'Blur', title: 'Parklife' } as never),
    ).rejects.toThrow('Prowlarr HTTP 500')
  })
})

describe('Usenet download', () => {
  it('waits for SABnzbd, then moves the audio out and clears the job', async () => {
    vi.useFakeTimers()
    const folder = join(dir, 'complete', 'Blur-Parklife')
    await mkdir(join(folder, 'CD1'), { recursive: true })
    await mkdir(join(folder, 'CD2'), { recursive: true })
    await writeFile(join(folder, 'CD1', '01 Girls & Boys.flac'), 'a')
    await writeFile(join(folder, 'CD2', '01 Tracy Jacks.flac'), 'b')
    await writeFile(join(folder, 'sample.flac'), 'c')
    await writeFile(join(folder, 'cover.jpg'), 'd')

    // Two polls downloading, then out of the queue: extracting, then done.
    let polls = 0
    sab.addurl = () => ({ nzo_ids: ['SABnzbd_nzo_1'] })
    sab.queue = (p) =>
      p.get('name') === 'delete'
        ? {}
        : ++polls <= 2
          ? { queue: { slots: [{ percentage: String(polls * 40), status: 'Downloading' }] } }
          : { queue: { slots: [] } }
    sab.history = (p) =>
      p.get('name') === 'delete'
        ? {}
        : polls < 4
          ? { history: { slots: [{ status: 'Extracting' }] } }
          : { history: { slots: [{ status: 'Completed', storage: folder }] } }

    const progress: number[] = []
    const dest = join(dir, 'work')
    const files = await run(source().download(candidate, dest, (p) => progress.push(p)))
    expect(files.map((f) => f.path)).toEqual([
      join(dest, '001-01 Girls & Boys.flac'),
      join(dest, '002-01 Tracy Jacks.flac'),
    ])
    expect(await readdir(dest)).toHaveLength(2)
    expect(existsSync(folder)).toBe(false)
    expect(progress).toEqual([40, 80, 100])
    expect(calls).toContain('history:delete')
  })

  it("maps SABnzbd's folder onto DJ Llama's when the paths differ", async () => {
    vi.useFakeTimers()
    const local = join(dir, 'mine')
    await mkdir(join(local, 'Blur-Parklife'), { recursive: true })
    await writeFile(join(local, 'Blur-Parklife', '01.mp3'), 'a')
    sab.addurl = () => ({ nzo_ids: ['n2'] })
    sab.queue = () => ({ queue: { slots: [] } })
    sab.history = () => ({
      history: { slots: [{ status: 'Completed', storage: '/sab/complete/Blur-Parklife' }] },
    })
    sab.get_config = () => ({ config: { misc: { complete_dir: '/sab/complete' } } })
    const files = await run(source({ downloadsPath: local }).download(candidate, join(dir, 'w')))
    expect(files).toHaveLength(1)
  })

  it('cleans up and reports a failed, empty or refused job', async () => {
    vi.useFakeTimers()
    sab.addurl = () => ({ nzo_ids: ['n3'] })
    sab.queue = () => ({ queue: { slots: [] } })
    sab.history = () => ({ history: { slots: [{ status: 'Failed', fail_message: 'CRC error' }] } })
    await expect(run(source().download(candidate, dir))).rejects.toThrow(
      'Usenet download failed: CRC error',
    )
    expect(calls).toEqual(expect.arrayContaining(['queue:delete', 'history:delete']))

    const empty = join(dir, 'empty')
    await mkdir(empty)
    sab.history = () => ({ history: { slots: [{ status: 'Completed', storage: empty }] } })
    await expect(run(source().download(candidate, dir))).rejects.toThrow(
      'Release had no audio files',
    )

    sab.history = () => ({ history: { slots: [{ status: 'Completed' }] } })
    await expect(run(source().download(candidate, dir))).rejects.toThrow(/without a folder/)

    sab.addurl = () => ({ nzo_ids: [] })
    await expect(source().download(candidate, dir)).rejects.toThrow(
      'SABnzbd did not accept the NZB',
    )

    sab.addurl = () => ({ error: 'API Key Incorrect' })
    await expect(source().download(candidate, dir)).rejects.toThrow('SABnzbd: API Key Incorrect')

    sab.addurl = () => new Response('Access denied - Hostname verification failed', { status: 403 })
    await expect(source().download(candidate, dir)).rejects.toThrow(/host_whitelist/)
  })

  it('gives up on a stalled download', async () => {
    vi.useFakeTimers()
    sab.addurl = () => ({ nzo_ids: ['n4'] })
    sab.queue = () => ({ queue: { slots: [{ percentage: '12', status: 'Downloading' }] } })
    const p = source().download(candidate, dir)
    p.catch(() => {})
    for (let i = 0; i < 260; i++) await vi.advanceTimersByTimeAsync(5_000)
    await expect(p).rejects.toThrow('Usenet download stalled')
  })
})

describe('Usenet connection test', () => {
  it('needs an enabled Usenet indexer and a reachable SABnzbd', async () => {
    prowlarr['/api/v1/indexer'] = () =>
      json([
        { protocol: 'usenet', enable: true },
        { protocol: 'torrent', enable: true },
      ])
    sab.version = () => ({ version: '4.4.0' })
    expect(await source().testConnection()).toEqual({
      success: true,
      message: '1 Usenet indexer; SABnzbd 4.4.0',
    })
    prowlarr['/api/v1/indexer'] = () => json([{ protocol: 'usenet', enable: false }])
    expect(await source().testConnection()).toEqual({
      success: false,
      message: 'Prowlarr has no Usenet indexers enabled',
    })
    sab.version = () => new Response('', { status: 502 })
    expect(await source().testConnection()).toEqual({ success: false, message: 'SABnzbd HTTP 502' })
  })
})
