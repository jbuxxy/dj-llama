// @vitest-environment node
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { listPlexFiles } from '@/core/library/plex-files'

let server: Server
let url: string
let auto: unknown
let total: number
const songs = Array.from({ length: 2500 }, (_, i) => ({
  ...(i === 0 ? { deletedAt: 1 } : {}),
  Media: [{ Part: [{ file: `/plex/${i}.mp3` }] }],
}))

beforeAll(async () => {
  server = createServer((req, res) => {
    const q = new URL(req.url ?? '/', 'http://x')
    const start = Number(q.searchParams.get('X-Plex-Container-Start'))
    const size = Number(q.searchParams.get('X-Plex-Container-Size'))
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        MediaContainer: q.pathname.startsWith('/:/prefs')
          ? { Setting: auto === undefined ? [] : [{ id: 'autoEmptyTrash', value: auto }] }
          : { totalSize: total, Metadata: songs.slice(start, start + size) },
      }),
    )
  })
  await new Promise<void>((r) => server.listen(0, r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.close()
})
beforeEach(() => {
  auto = false
  total = songs.length
})
const list = () => listPlexFiles({ url, token: 't', sectionKeys: ['1'] })

it('lists every file across pages, trashed ones included', async () => {
  const files = await list()
  expect(files).toHaveLength(2500)
  expect(files?.[0]).toBe('/plex/0.mp3')
})

it("can't tell anything when Plex empties its trash by itself, or won't say", async () => {
  auto = true
  expect(await list()).toBeNull()
  auto = undefined
  expect(await list()).toBeNull()
})

it('fails rather than returning part of the list', async () => {
  total = 2600
  await expect(list()).rejects.toThrow('stopped part way')
})
