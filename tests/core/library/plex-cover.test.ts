import { afterEach, describe, expect, it, vi } from 'vitest'
import { plexCover } from '@/core/library/plex-cover'

const q = {
  url: 'http://plex.test/',
  token: 'secret',
  sectionKeys: ['4'],
  title: 'Swagger & Co',
  file: '/plex/NDA/06.mp3',
}
const track = (file: string, parentThumb?: string) => ({
  parentThumb,
  Media: [{ Part: [{ file }] }],
})
const calls: { url: URL; token: string | null }[] = []

function plexWith(tracks: unknown[], type = 'image/jpeg') {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: new URL(url), token: new Headers(init.headers).get('X-Plex-Token') })
    return url.includes('/photo/')
      ? new Response('jpeg', { headers: { 'Content-Type': type } })
      : Response.json({ MediaContainer: { Metadata: tracks } })
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  calls.length = 0
})

describe('plexCover', () => {
  it('takes the artwork of the song with this exact file', async () => {
    plexWith([
      track('/plex/Other/06.mp3', '/library/metadata/1/thumb/1'),
      track(q.file, '/library/metadata/2/thumb/9'),
    ])
    expect(String(await plexCover(q))).toBe('jpeg')
    expect(calls[0]?.url.searchParams.get('title')).toBe('Swagger & Co')
    expect(calls[1]?.url.searchParams.get('url')).toBe('/library/metadata/2/thumb/9')
    // The token travels in a header, not in the address.
    expect(calls.every((c) => c.token === 'secret' && !c.url.href.includes('secret'))).toBe(true)
  })

  it('has nothing when Plex lacks the file, its artwork, or a usable picture', async () => {
    plexWith([track('/plex/Other/06.mp3', '/library/metadata/1/thumb/1')])
    expect(await plexCover(q)).toBeNull()
    plexWith([track(q.file)])
    expect(await plexCover(q)).toBeNull()
    plexWith([track(q.file, 'http://elsewhere.test/x.jpg')])
    expect(await plexCover(q)).toBeNull()
    plexWith([track(q.file, '/library/metadata/2/thumb/9')], 'text/html')
    expect(await plexCover(q)).toBeNull()
  })

  it('finds a title that Plex spells with other quotes', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/photo/'))
        return new Response('jpeg', { headers: { 'Content-Type': 'image/jpeg' } })
      const found = new URL(url).searchParams.get('title') === 'Believe'
      const Metadata = found ? [track(q.file, '/library/metadata/2/thumb/9')] : []
      return Response.json({ MediaContainer: { Metadata } })
    })
    expect(String(await plexCover({ ...q, title: "Can't Believe It" }))).toBe('jpeg')
  })

  it('has nothing when Plex is unreachable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', async () => {
      throw new Error('refused')
    })
    expect(await plexCover(q)).toBeNull()
  })
})
