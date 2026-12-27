import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// Just enough of Plex's playlist API to edit playlists against.
export type FakeEntry = { ratingKey: string; playlistItemID: number }

export async function startFakePlex() {
  const tracks = new Map<string, { title: string; file: string }>()
  const playlists = new Map<string, { title: string; smart?: boolean; items: FakeEntry[] }>()
  const state = { failMove: false, ignoreAdd: false, failRead: false, writes: [] as string[] }
  let nextItem = 1000

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname
    const json = (MediaContainer: unknown) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ MediaContainer }))
    }
    const meta = (key: string) => ({
      ratingKey: key,
      title: tracks.get(key)?.title,
      Media: [{ Part: [{ file: tracks.get(key)?.file }] }],
    })
    if (req.method !== 'GET') state.writes.push(`${req.method} ${p}`)
    if (p === '/') return json({ machineIdentifier: 'machine' })
    if (p === '/playlists') {
      return json({
        Metadata: [...playlists].map(([ratingKey, l]) => ({
          ratingKey,
          title: l.title,
          smart: l.smart,
        })),
      })
    }
    if (p.startsWith('/library/sections/')) {
      const title = (url.searchParams.get('title') ?? '').toLowerCase()
      return json({
        Metadata: [...tracks]
          .filter(([, t]) => t.title.toLowerCase().includes(title))
          .map(([k]) => meta(k)),
      })
    }
    const m = p.match(/^\/playlists\/(\w+)\/items(?:\/(\d+))?(\/move)?$/)
    const list = m && playlists.get(m[1] as string)
    if (!m || !list) {
      res.statusCode = 404
      return res.end()
    }
    if (req.method === 'GET') {
      if (state.failRead) {
        res.statusCode = 400
        return res.end('no')
      }
      return json({
        totalSize: list.items.length,
        Metadata: list.items.map((i) => ({
          ...meta(i.ratingKey),
          playlistItemID: i.playlistItemID,
        })),
      })
    }
    const at = list.items.findIndex((i) => i.playlistItemID === Number(m[2]))
    if (req.method === 'DELETE') {
      list.items.splice(at, 1)
      return res.end()
    }
    if (m[3]) {
      if (!state.failMove) {
        const [item] = list.items.splice(at, 1)
        const after = list.items.findIndex(
          (i) => i.playlistItemID === Number(url.searchParams.get('after')),
        )
        list.items.splice(after + 1, 0, item as FakeEntry)
      }
      return json({})
    }
    if (!state.ignoreAdd) {
      const key = (url.searchParams.get('uri') ?? '').split('/').pop() as string
      list.items.push({ ratingKey: key, playlistItemID: nextItem++ })
    }
    return res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tracks,
    playlists,
    state,
    setPlaylist(key: string, title: string, keys: string[]) {
      playlists.set(key, {
        title,
        items: keys.map((ratingKey) => ({ ratingKey, playlistItemID: nextItem++ })),
      })
    },
    order: (key: string) => playlists.get(key)?.items.map((i) => i.ratingKey),
    reset() {
      tracks.clear()
      playlists.clear()
      Object.assign(state, { failMove: false, ignoreAdd: false, failRead: false, writes: [] })
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
