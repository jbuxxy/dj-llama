// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ apple: {} as Record<string, unknown> }))
vi.mock('@/core/clients/apple-music', () => ({
  getDeveloperToken: async () => 'dev',
  fetchCatalog: async (path: string) => {
    const key = path.replace('/v1/catalog/us', '')
    const hit = Object.entries(h.apple).find(([k]) => key.startsWith(k))?.[1]
    if (hit instanceof Error) throw hit
    return hit ?? {}
  },
}))
vi.mock('@/core/catalog/cache', () => ({
  cachedCatalog: (_p: string, _k: string, load: () => unknown) => load(),
}))

const { createAppleCatalogProvider } = await import('@/core/catalog/providers/apple')
const { createDeezerCatalogProvider, deezerGet } = await import('@/core/catalog/providers/deezer')
const { createCatalog } = await import('@/core/catalog')

const song = (id: string, albumId: string, over: Record<string, unknown> = {}) => ({
  id,
  attributes: {
    name: 'Walking On Sunshine',
    artistName: 'Katrina & The Waves',
    isrc: 'GB1',
    durationInMillis: 239_000,
    url: `https://music.apple.com/us/album/x/${albumId}?i=${id}`,
    ...over,
  },
})
const album = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  attributes: { name, artistName: 'Katrina & The Waves', releaseDate: '1985-03-01', ...over },
})

describe('Apple Music catalog provider', () => {
  beforeEach(() => {
    h.apple = {}
  })

  it('searches songs and fills in their albums', async () => {
    h.apple['/search?types=songs'] = { results: { songs: { data: [song('1', '100')] } } }
    h.apple['/albums?ids=100'] = { data: [album('100', 'Walking On Sunshine', { upc: '5099' })] }
    const [t] = await createAppleCatalogProvider().searchTrack('Katrina', 'Walking')
    expect(t).toMatchObject({
      provider: 'apple',
      isrc: 'GB1',
      album: { id: '100', upc: '5099', releaseDate: '1985-03-01' },
    })
  })

  it('looks up by ISRC, UPC, album search and artist', async () => {
    h.apple['/songs?filter[isrc]=GB1'] = {
      data: [{ ...song('2', '200'), relationships: { albums: { data: [album('200', 'Hits')] } } }],
    }
    expect((await createAppleCatalogProvider().byIsrc!('GB1'))[0]?.album?.title).toBe('Hits')

    h.apple['/albums?filter[upc]=1'] = { data: [album('300', 'A')] }
    h.apple['/albums?filter[upc]=2'] = new Error('500')
    h.apple['/albums?filter[upc]=3'] = { data: [album('300', 'A')] }
    expect(
      (await createAppleCatalogProvider().albumsByUpc!(['1', '2', '3'])).map((a) => a.id),
    ).toEqual(['300'])

    h.apple['/search?types=albums'] = { results: { albums: { data: [album('400', 'B')] } } }
    expect((await createAppleCatalogProvider().searchAlbum!('K', 'B'))[0]?.id).toBe('400')

    h.apple['/search?types=artists'] = {
      results: { artists: { data: [{ id: '9', attributes: { name: 'katrina & the waves' } }] } },
    }
    h.apple['/artists/9/albums'] = {
      data: [
        album('1', 'Old', { releaseDate: '1983-01-01' }),
        album('2', 'New', { releaseDate: '1985-01-01' }),
      ],
    }
    expect(
      (await createAppleCatalogProvider().artistAlbums!('Katrina & The Waves')).map((a) => a.title),
    ).toEqual(['New', 'Old'])
    h.apple['/search?types=artists'] = { results: { artists: { data: [] } } }
    expect(await createAppleCatalogProvider().artistAlbums!('Nobody')).toEqual([])
  })

  it('lists an album with its tracks', async () => {
    h.apple['/albums/100'] = {
      data: [
        {
          ...album('100', 'Walking On Sunshine', { artwork: { url: 'https://i/{w}x{h}.jpg' } }),
          relationships: { tracks: { data: [song('1', '100', { trackNumber: 1 })] } },
        },
      ],
    }
    const [t] = await createAppleCatalogProvider().albumTracks!('100')
    expect(t).toMatchObject({ trackNumber: 1, album: { coverUrl: 'https://i/1200x1200.jpg' } })
  })
})

describe('Deezer catalog provider', () => {
  let routes: Record<string, unknown>
  beforeEach(() => {
    routes = {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = new URL(url)
        const key = decodeURIComponent(`${u.pathname}${u.search}`)
        const hit = Object.entries(routes).find(([k]) => key.startsWith(k))?.[1]
        if (hit instanceof Response) return hit
        return new Response(JSON.stringify(hit ?? { error: { code: 800, message: 'no data' } }))
      }),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('searches tracks and reads their albums, marking compilations', async () => {
    routes['/search/track'] = {
      data: [
        { id: 1, title: 'Song 2', isrc: 'GB1', duration: 122, album: { id: 10, title: 'Blur' } },
      ],
    }
    routes['/album/10'] = {
      id: 10,
      title: 'Blur: The Best Of',
      record_type: 'album',
      artist: { id: 5, name: 'Blur' },
    }
    const [t] = await createDeezerCatalogProvider().searchTrack('Blur', 'Song 2')
    expect(t).toMatchObject({
      id: '1',
      durationMs: 122_000,
      album: { isCompilation: true, artistName: 'Blur' },
    })
  })

  it('looks up by ISRC, UPC, album search and artist, and lists album tracks', async () => {
    routes['/track/isrc:GB1'] = { id: 1, title: 'Song 2', album: { id: 10, title: 'Blur' } }
    routes['/album/10/tracks'] = { data: [{ id: 1, title: 'Song 2', track_position: 2 }] }
    routes['/album/10'] = {
      id: 10,
      title: 'Blur',
      record_type: 'single',
      artist: { id: 5, name: 'Blur' },
    }
    const p = createDeezerCatalogProvider()
    expect((await p.byIsrc!('GB1'))[0]?.album?.isSingle).toBe(true)
    expect(await p.byIsrc!('NOPE')).toEqual([])

    routes['/album/upc:1'] = { id: 10, title: 'Blur' }
    expect((await p.albumsByUpc!(['1', '1', 'x'])).map((a) => a.id)).toEqual(['10'])

    routes['/search/album'] = { data: [{ id: 11, title: 'Parklife', record_type: 'compile' }] }
    expect((await p.searchAlbum!('Blur', 'Parklife'))[0]?.isCompilation).toBe(true)

    routes['/search/artist'] = { data: [{ id: 5, name: 'Blur' }] }
    routes['/artist/5/albums'] = {
      data: [
        { id: 1, title: 'Old', release_date: '1991-01-01' },
        { id: 2, title: 'New', release_date: '2023-01-01' },
      ],
    }
    expect((await p.artistAlbums!('blur')).map((a) => [a.title, a.artistName])).toEqual([
      ['New', 'Blur'],
      ['Old', 'Blur'],
    ])
    expect(await p.artistAlbums!('Oasis')).toEqual([])

    expect((await p.albumTracks!('10'))[0]).toMatchObject({ trackNumber: 2, artistName: 'Blur' })
  })

  it('retries the quota error, and reports other errors', async () => {
    vi.useFakeTimers()
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        ++n === 1
          ? new Response(JSON.stringify({ error: { code: 4, message: 'Quota limit exceeded' } }))
          : new Response(JSON.stringify({ id: 1 })),
      ),
    )
    const p = deezerGet<{ id: number }>('/quota-test')
    await vi.advanceTimersByTimeAsync(2_500)
    expect(await p).toEqual({ id: 1 })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 503 })),
    )
    await expect(deezerGet('/down')).rejects.toThrow('Deezer returned 503')
  })
})

describe('createCatalog', () => {
  const t = (over: Record<string, unknown> = {}) => ({
    provider: 'apple' as const,
    id: '1',
    title: 'Song 2',
    artistName: 'Blur',
    isrc: 'GB1',
    durationMs: 122_000,
    album: {
      provider: 'apple' as const,
      id: 'a1',
      title: 'Blur',
      artistName: 'Blur',
      releaseDate: '1997-02-10',
    },
    ...over,
  })

  it('finds the recording and its original album, skipping a broken provider', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken = {
      id: 'deezer' as const,
      searchTrack: vi.fn(async () => Promise.reject(new Error('down'))),
    }
    const apple = {
      id: 'apple' as const,
      searchTrack: vi.fn(async () => [t()]),
      byIsrc: vi.fn(async () => [
        t({
          id: '2',
          album: {
            provider: 'apple',
            id: 'a2',
            title: 'Hits',
            artistName: 'Various',
            releaseDate: '2010-01-01',
            isCompilation: true,
          },
        }),
      ]),
    }
    const c = createCatalog([broken, apple] as never)
    const found = await c.resolveRecording({
      artistName: 'Blur',
      title: 'Song 2',
      durationMs: 122_000,
    })
    expect(found).toMatchObject({ provider: 'apple', isrc: 'GB1', originalAlbum: { id: 'a1' } })
    expect(found?.versions).toHaveLength(2)
    expect(c.health()).toMatchObject({
      deezer: { ok: false, lastError: 'down' },
      apple: { ok: true },
    })
    expect(c.providers()).toEqual(['deezer', 'apple'])
    expect(warn).toHaveBeenCalled()
  })

  it('finds an album on a later provider when the first lists only the wrong ones', async () => {
    const wrong = { provider: 'apple', id: 'w', title: 'Other', artistName: 'X' }
    const right = { provider: 'deezer', id: 'r', title: 'A', artistName: 'X' }
    const c = createCatalog([
      { id: 'apple', searchTrack: vi.fn(), searchAlbum: vi.fn(async () => [wrong]) },
      { id: 'youtube', searchTrack: vi.fn() },
      {
        id: 'deezer',
        searchTrack: vi.fn(),
        searchAlbum: vi.fn(async () => {
          throw new Error('down')
        }),
      },
      { id: 'deezer', searchTrack: vi.fn(), searchAlbum: vi.fn(async () => [right]) },
    ] as never)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pick = (title: string) => (albums: Array<{ title: string }>) =>
      albums.find((a) => a.title === title) ?? null
    expect(await c.findAlbum('X', 'A', pick('A') as never)).toBe(right)
    expect(await c.findAlbum('X', 'Z', pick('Z') as never)).toBeNull()
  })

  it('returns null when nobody has the song', async () => {
    const c = createCatalog([{ id: 'apple', searchTrack: vi.fn(async () => []) }] as never)
    expect(await c.resolveRecording({ artistName: 'Nobody', title: 'Nothing' })).toBeNull()
  })

  it('answers album lookups from the first provider with results', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const albumA = { provider: 'apple', id: 'a', title: 'A', artistName: 'X' }
    const c = createCatalog([
      {
        id: 'apple',
        searchTrack: vi.fn(),
        searchAlbum: vi.fn(async () => []),
        albumsByUpc: vi.fn(async () => {
          throw new Error('x')
        }),
        albumTracks: vi.fn(async () => {
          throw new Error('tracks down')
        }),
      },
      {
        id: 'deezer',
        searchTrack: vi.fn(),
        searchAlbum: vi.fn(async () => [albumA]),
        albumsByUpc: vi.fn(async () => [albumA]),
        artistAlbums: vi.fn(async () => [albumA]),
      },
    ] as never)
    expect(await c.searchAlbum('X', 'A')).toEqual([albumA])
    expect(await c.albumsByUpc(['1'])).toEqual([albumA])
    expect(await c.artistAlbums('X')).toEqual([albumA])
    expect(await c.albumTracks(albumA as never)).toEqual([])
    expect(await c.albumTracks({ ...albumA, provider: 'youtube' } as never)).toEqual([])
  })
})
