import PQueue from 'p-queue'
import { errMsg } from '@/core/validation'

// Plex's artwork for a song's album, for albums whose files carry no cover.

const TIMEOUT_MS = 8_000
const MAX_BYTES = 2_000_000
const requests = new PQueue({ concurrency: 3 })

type PlexTrack = { parentThumb?: string; Media?: { Part?: { file?: string }[] }[] }

export type PlexCoverQuery = {
  url: string
  token: string
  sectionKeys: string[]
  title: string
  /** The song's file as Plex sees it: titles alone aren't unique. */
  file: string
}

/** A small JPEG, or null when Plex has none or can't be asked. */
export const plexCover = (q: PlexCoverQuery): Promise<Buffer | null> =>
  requests.add(() =>
    find(q).catch((err) => {
      console.warn('[plex-cover] lookup failed:', errMsg(err))
      return null
    }),
  )

async function find(q: PlexCoverQuery): Promise<Buffer | null> {
  const get = async (path: string, accept: string) => {
    const res = await fetch(`${q.url.replace(/\/+$/, '')}${path}`, {
      headers: { 'X-Plex-Token': q.token, Accept: accept },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`Plex answered ${res.status}`)
    return res
  }
  // Plex may spell the title with other quotes or dashes; its longest word
  // still finds the song, and the file decides.
  const word = q.title.match(/[\p{L}\p{N}]+/gu)?.sort((a, b) => b.length - a.length)[0]
  const search = async (key: string, title: string) => {
    const query = new URLSearchParams({ type: '10', title })
    const path = `/library/sections/${encodeURIComponent(key)}/all?${query}`
    const res = await get(path, 'application/json')
    const body = (await res.json()) as { MediaContainer?: { Metadata?: PlexTrack[] } }
    return body.MediaContainer?.Metadata?.find((t) =>
      t.Media?.some((m) => m.Part?.some((p) => p.file === q.file)),
    )
  }
  for (const key of q.sectionKeys) {
    const track =
      (await search(key, q.title)) ??
      (word && word !== q.title ? await search(key, word) : undefined)
    const thumb = track?.parentThumb
    // Plex's own artwork only, never an address elsewhere.
    if (!thumb?.startsWith('/library/')) continue
    const size = new URLSearchParams({ width: '240', height: '240', minSize: '1', url: thumb })
    const image = await get(`/photo/:/transcode?${size}`, 'image/jpeg')
    if (!image.headers.get('content-type')?.startsWith('image/jpeg')) continue
    const data = Buffer.from(await image.arrayBuffer())
    if (data.length > 0 && data.length <= MAX_BYTES) return data
  }
  return null
}
