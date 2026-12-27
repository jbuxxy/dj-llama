// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDeezerSource } from '@/core/acquire/sources/deezer'

// A fake Deezer: the private gateway (by method), the public API (by path),
// the media endpoint and the stream.
let options: Record<string, unknown>
let songData: Record<string, unknown>
let pub: Record<string, unknown>
let media: unknown
let stream: () => Response
let gwCalls: string[]
let dir: string

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { headers })

const fetchImpl = vi.fn(async (input: string) => {
  const url = new URL(input)
  if (url.host === 'www.deezer.com') {
    const method = url.searchParams.get('method') ?? ''
    gwCalls.push(method)
    if (method === 'deezer.getUserData') {
      return json(
        {
          results: options.invalid
            ? { USER: { USER_ID: 0 } }
            : {
                checkForm: 'tok',
                OFFER_NAME: 'Deezer Premium',
                USER: { USER_ID: 1, OPTIONS: options },
              },
        },
        { 'set-cookie': 'sid=abc; path=/' },
      )
    }
    if (method === 'song.getData') return json({ results: songData, error: {} })
    return json({ results: null, error: { GATEWAY_ERROR: 'nope' } })
  }
  if (url.host === 'api.deezer.com') {
    const key = `${url.pathname}${url.search}`
    return json(pub[key] ?? pub[url.pathname] ?? { error: { message: 'no data' } })
  }
  if (url.host === 'media.deezer.com') return json(media)
  return stream()
}) as unknown as typeof fetch

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deezer-'))
  options = { web_hq: true, license_token: 'lic' }
  songData = { TRACK_TOKEN: 'tt', FILESIZE_MP3_128: 1, FILESIZE_MP3_320: 2, FILESIZE_FLAC: 3 }
  pub = {}
  media = { data: [{ media: [{ sources: [{ url: 'https://cdn.example/stream' }] }] }] }
  stream = () => new Response('x'.repeat(1000), { headers: { 'content-length': '1000' } })
  gwCalls = []
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const track = (over: Record<string, unknown> = {}) => ({
  id: 11,
  title: 'Song 2',
  duration: 122,
  isrc: 'GBAYE9600010',
  track_position: 2,
  disk_number: 1,
  artist: { name: 'Blur' },
  album: { id: 5, title: 'Blur', cover_xl: 'https://img/blur.jpg', release_date: '1997-02-10' },
  ...over,
})

const source = () => createDeezerSource({ arl: 'ARL', fetchImpl })

describe('Deezer session', () => {
  it("offers only the formats the account's plan allows", async () => {
    expect(await source().deliverable()).toEqual(['standard', 'high'])
    options.web_lossless = true
    expect(await source().deliverable()).toEqual(['standard', 'high', 'lossless'])
  })

  it('tests the connection, and explains an expired ARL', async () => {
    expect(await source().testConnection()).toEqual({
      success: true,
      message: 'Connected to Deezer Premium (best quality: high)',
    })
    options.invalid = true
    expect(await source().testConnection()).toEqual({
      success: false,
      message: 'Deezer ARL is invalid or expired -- paste a fresh one in Settings',
    })
  })
})

describe('Deezer search', () => {
  it('finds a song by ISRC at the best format the plan and file allow', async () => {
    pub['/track/isrc:GBAYE9600010'] = track()
    const [hit] = await source().search({
      kind: 'track',
      artistName: 'Blur',
      title: 'Song 2',
      isrc: 'GBAYE9600010',
    } as never)
    expect(hit).toEqual({
      source: 'deezer',
      tier: 'high',
      label: 'Deezer MP3 320',
      ref: { trackIds: [11], format: 'MP3_320' },
    })
  })

  it('falls back to a search, checking title, length and recording', async () => {
    pub['/search'] = {
      data: [
        track({ id: 1, title: 'Beetlebum' }),
        track({ id: 2, duration: 300 }),
        track({ id: 3 }),
        track({ id: 4 }),
      ],
    }
    pub['/track/3'] = track({ id: 3, isrc: 'OTHER' })
    pub['/track/4'] = track({ id: 4 })
    const [hit] = await source().search({
      kind: 'track',
      artistName: 'Blur',
      title: 'Song 2',
      isrc: 'GBAYE9600010',
      durationMs: 122_000,
    } as never)
    expect(hit?.ref.trackIds).toEqual([4])
  })

  it("finds a compilation song in its album's tracklist when Deezer credits someone else", async () => {
    // Apple credits the compiler ("Fil Callendar"); Deezer the performer.
    // Neither the plain search nor the album:"..." filter finds it.
    pub['/search'] = { data: [] }
    pub['/search/album'] = {
      data: [
        { id: 70, title: 'Lovers Rock (The Soulful Sound of Romantic Reggae)' },
        { id: 71, title: 'Something Else' },
      ],
    }
    const onAlbum = (over: Record<string, unknown>) =>
      track({
        artist: { name: 'Delroy Wilson' },
        album: { id: 70, title: 'Lovers Rock (The Soulful Sound of Romantic Reggae)' },
        ...over,
      })
    pub['/album/70/tracks'] = {
      data: [
        onAlbum({ id: 81, title: 'Hooked On You', duration: 250 }), // wrong length
        onAlbum({ id: 82, title: 'Choose Me', duration: 300 }), // wrong title
        onAlbum({ id: 83, title: 'Hooked On You', duration: 300 }),
      ],
    }
    pub['/track/83'] = onAlbum({ id: 83, title: 'Hooked On You', duration: 300 })
    const [hit] = await source().search({
      kind: 'track',
      artistName: 'Fil Callendar',
      title: 'Hooked On You',
      albumTitle: 'Lovers Rock (The Soulful Sound of Romantic Reggae)',
      durationMs: 301_000,
    } as never)
    expect(hit?.ref).toMatchObject({ trackIds: [83], creditedArtist: 'Delroy Wilson' })

    // Not playable on Deezer, or no known length: nothing.
    pub['/track/83'] = onAlbum({ id: 83, title: 'Hooked On You', duration: 300, readable: false })
    expect(
      await source().search({
        kind: 'track',
        artistName: 'Fil Callendar',
        title: 'Hooked On You',
        albumTitle: 'Lovers Rock (The Soulful Sound of Romantic Reggae)',
        durationMs: 301_000,
      } as never),
    ).toEqual([])
    expect(
      await source().search({
        kind: 'track',
        artistName: 'Fil Callendar',
        title: 'Hooked On You',
        albumTitle: 'Lovers Rock (The Soulful Sound of Romantic Reggae)',
      } as never),
    ).toEqual([])
  })

  it('finds nothing when no format is available or no song matches', async () => {
    pub['/search'] = { data: [] }
    expect(await source().search({ kind: 'track', artistName: 'A', title: 'B' } as never)).toEqual(
      [],
    )
    pub['/search'] = { data: [track()] }
    pub['/track/11'] = track()
    songData = { TRACK_TOKEN: 'tt' }
    expect(
      await source().search({ kind: 'track', artistName: 'Blur', title: 'Song 2' } as never),
    ).toEqual([])
  })

  it('finds an album by UPC, or through the wanted song', async () => {
    pub['/album/upc:724384260958'] = { id: 5 }
    pub['/album/5/tracks'] = { data: [track(), track({ id: 12, readable: false })] }
    const [byUpc] = await source().search({
      kind: 'album',
      artistName: 'Blur',
      title: 'Blur',
      upc: '724384260958',
    } as never)
    expect(byUpc).toMatchObject({
      label: 'Deezer MP3 320 album (1 tracks)',
      ref: { albumId: 5, trackIds: [11] },
    })

    pub['/track/isrc:GBAYE9600010'] = track()
    const [bySong] = await source().search({
      kind: 'album',
      artistName: 'Blur',
      title: 'Blur',
      wantedTrackTitle: 'Song 2',
      isrc: 'GBAYE9600010',
    } as never)
    expect(bySong?.ref.albumId).toBe(5)

    // The album must contain that song.
    expect(
      await source().search({
        kind: 'album',
        artistName: 'Blur',
        title: 'Blur',
        upc: '724384260958',
        wantedTrackTitle: 'Tender',
      } as never),
    ).toEqual([])
    expect(
      await source().search({ kind: 'album', artistName: 'Blur', title: 'Blur' } as never),
    ).toEqual([])
  })
})

describe('Deezer albums whose barcode does not match', () => {
  const songs = [
    { title: 'Ash and Snow', isrc: 'US1', durationMs: 208_306 },
    { title: 'The Wheel', isrc: 'US2', durationMs: 187_592 },
  ]
  const wanted = {
    kind: 'album',
    artistName: 'Various Artists',
    title: 'Sunrise - The Album',
    upc: '00881061541134',
    tracks: songs,
  } as never
  const listed = (over: Record<string, unknown>[] = [{}, {}]) =>
    songs.map((s, i) =>
      track({
        id: 100 + i,
        title: s.title,
        isrc: s.isrc,
        duration: Math.floor(s.durationMs / 1000),
        ...over[i],
      }),
    )
  const search = async () => (await source().search(wanted))[0]?.ref

  it.each([
    ['00881061541134', '881061541134'],
    ['00050087597764', '050087597764'],
    ['05099902987651', '5099902987651'],
  ])('looks up the padded barcode %s as %s', async (upc, form) => {
    pub[`/album/upc:${form}`] = { id: 5 }
    pub['/album/5/tracks'] = { data: [track()] }
    const [hit] = await source().search({
      kind: 'album',
      artistName: 'Blur',
      title: 'Blur',
      upc,
    } as never)
    expect(hit?.ref.albumId).toBe(5)
  })

  it('finds the album by title, past its singles and score', async () => {
    pub['/search/album'] = {
      data: [
        { id: 1, title: 'The Wheel (From Sunrise - The Album)', nb_tracks: 1 },
        { id: 2, title: 'Sunrise - The Score', nb_tracks: 2 },
        { id: 3, title: 'Sunrise - The Album', nb_tracks: 2 },
      ],
    }
    pub['/album/2/tracks'] = { data: listed() }
    pub['/album/3/tracks'] = { data: listed() }
    expect(await search()).toMatchObject({ albumId: 3, trackIds: [100, 101] })
  })

  it('accepts other ISRCs only when title and length agree', async () => {
    pub['/search/album'] = { data: [{ id: 3, title: 'Sunrise - The Album', nb_tracks: 2 }] }
    pub['/album/3/tracks'] = { data: listed([{ isrc: 'X' }, {}]) }
    expect(await search()).toMatchObject({ albumId: 3 })
    pub['/album/3/tracks'] = { data: listed([{ isrc: 'X', duration: 300 }, {}]) }
    expect(await search()).toBeUndefined()
    pub['/album/3/tracks'] = { data: listed([{ isrc: 'X', title: 'Other' }, {}]) }
    expect(await search()).toBeUndefined()
  })

  it('rejects another edition or one with unplayable songs', async () => {
    pub['/search/album'] = { data: [{ id: 3, title: 'Sunrise - The Album (Deluxe Edition)' }] }
    pub['/album/3/tracks'] = { data: [...listed(), track()] }
    expect(await search()).toBeUndefined()
    pub['/album/3/tracks'] = { data: listed([{ readable: false }, {}]) }
    expect(await search()).toBeUndefined()
  })
})

describe('Deezer download', () => {
  const candidate = {
    source: 'deezer' as const,
    tier: 'high' as const,
    label: '',
    ref: { trackIds: [11], format: 'MP3_320' },
  }

  it('streams each track to disk with its tags', async () => {
    // Under one 2048-byte chunk: never encrypted, so no Blowfish needed here.
    pub['/track/11'] = track()
    const progress: number[] = []
    const files = await source().download(candidate, dir, (p) => progress.push(p))
    expect(files).toEqual([
      {
        path: join(dir, '001-11.mp3'),
        hint: expect.objectContaining({
          title: 'Song 2',
          albumTitle: 'Blur',
          trackNumber: 2,
          durationMs: 122_000,
          releaseDate: '1997-02-10',
        }),
      },
    ])
    expect((await readFile(join(dir, '001-11.mp3'))).length).toBe(1000)
    expect(progress.at(-1)).toBe(100)
  })

  it('reports a missing stream and a failed one', async () => {
    pub['/track/11'] = track()
    media = { data: [{ errors: [{ code: 2002 }] }] }
    await expect(source().download(candidate, dir)).rejects.toThrow(
      'Deezer has no MP3_320 stream for track 11',
    )
    media = { data: [{ media: [{ sources: [{ url: 'https://cdn.example/s' }] }] }] }
    stream = () => new Response('', { status: 403 })
    await expect(source().download(candidate, dir)).rejects.toThrow('Deezer stream HTTP 403')
  })

  it('surfaces gateway and public API errors', async () => {
    pub['/track/11'] = { error: { message: 'Quota limit exceeded' } }
    await expect(source().download(candidate, dir)).rejects.toThrow(
      'Deezer API /track/11: Quota limit exceeded',
    )
  })
})
