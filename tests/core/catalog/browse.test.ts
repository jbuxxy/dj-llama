// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Apple Music, Deezer and the YouTube Music bridge, faked by path. A path
// missing from a map answers empty; an Error value is thrown.
const h = vi.hoisted(() => ({
  apple: {} as Record<string, unknown>,
  deezer: {} as Record<string, unknown>,
  yt: {} as Record<string, unknown>,
}))
const answer = (map: Record<string, unknown>, key: string) => {
  const hit = Object.entries(map).find(([k]) => key.startsWith(k))?.[1]
  if (hit instanceof Error) throw hit
  return hit ?? {}
}
vi.mock('@/core/clients/apple-music', () => ({
  getDeveloperToken: async () => 'dev',
  fetchCatalog: async (path: string) => answer(h.apple, path.replace('/v1/catalog/us', '')),
}))
vi.mock('@/core/catalog/providers/deezer', () => ({
  deezerGet: async (path: string) => answer(h.deezer, path),
}))
vi.mock('@/core/acquire/sources/youtube', () => ({
  bridge: async (args: string[]) => answer(h.yt, args.join(' ')),
}))

const browse = await import('@/core/catalog/browse')

beforeEach(() => {
  h.apple = {}
  h.deezer = {}
  h.yt = {}
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

const ampAlbum = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  attributes: {
    name,
    artistName: 'Blur',
    releaseDate: '1994-04-25',
    trackCount: 16,
    artwork: { url: 'https://img/{w}x{h}.jpg' },
    ...over,
  },
})

describe('searchCatalog', () => {
  it('answers from Apple Music, dropping the catch-all "Music" genre', async () => {
    h.apple['/search?types=artists,albums'] = {
      results: {
        artists: {
          data: [{ id: '1', attributes: { name: 'Blur', genreNames: ['Rock', 'Music'] } }],
        },
        albums: {
          data: [
            ampAlbum('10', 'Parklife'),
            ampAlbum('11', 'Country House - Single', { isSingle: true }),
            ampAlbum('12', 'The Special Collectors Edition - EP'),
            ampAlbum('13', 'Live at the Budokan'),
            ampAlbum('14', 'Best Of', { isCompilation: true }),
          ],
        },
      },
    }
    const res = await browse.searchCatalog('blur')
    expect(res.artists).toEqual([
      { id: 'apple:1', name: 'Blur', genres: ['Rock'], imageUrl: undefined },
    ])
    expect(res.albums.map((a) => [a.title, a.kind])).toEqual([
      ['Parklife', 'album'],
      ['Country House', 'single'],
      ['The Special Collectors Edition', 'ep'],
      ['Live at the Budokan', 'live'],
      ['Best Of', 'compilation'],
    ])
    expect(res.albums[0]?.coverUrl).toBe('https://img/600x600.jpg')
  })

  it('falls back to Deezer, then YouTube Music, when Apple has nothing or fails', async () => {
    h.apple['/search'] = new Error('503')
    h.deezer['/search/artist'] = { data: [{ id: 5, name: 'Blur', picture_xl: 'https://dz/p.jpg' }] }
    h.deezer['/search/album'] = {
      data: [
        {
          id: 50,
          title: 'Blur: The Best Of',
          record_type: 'album',
          artist: { id: 5, name: 'Blur' },
        },
        { id: 51, title: 'Tender', record_type: 'single' },
        { id: 52, title: 'Bustin', record_type: 'ep' },
      ],
    }
    const dz = await browse.searchCatalog('blur')
    expect(dz.artists[0]).toMatchObject({ id: 'deezer:5', imageUrl: 'https://dz/p.jpg' })
    expect(dz.albums.map((a) => a.kind)).toEqual(['compilation', 'single', 'ep'])

    h.deezer = {}
    h.yt.search = {
      albums: [
        { browseId: 'MP1', title: 'Blur', artists: ['Blur'], type: 'Album', year: '1997' },
        { browseId: 'MP2', title: 'Song 2', artists: ['Blur'], type: 'Single' },
      ],
    }
    const yt = await browse.searchCatalog('blur')
    expect(yt.albums.map((a) => [a.id, a.kind])).toEqual([
      ['youtube:MP1', 'album'],
      ['youtube:MP2', 'single'],
    ])
  })
})

describe('searchSongs', () => {
  it("reads Apple songs and their albums' real types", async () => {
    h.apple['/search?types=songs'] = {
      results: {
        songs: {
          data: [
            {
              id: '100',
              attributes: {
                name: 'Song 2',
                artistName: 'Blur',
                albumName: 'Blur',
                isrc: 'GB1',
                durationInMillis: 122_000,
                url: 'https://music.apple.com/us/album/blur/200?i=100',
              },
            },
          ],
        },
      },
    }
    h.apple['/albums?ids=200'] = { data: [ampAlbum('200', 'Blur', { isCompilation: true })] }
    const [song] = await browse.searchSongs('song 2')
    expect(song).toMatchObject({
      id: 'apple:100',
      isrc: 'GB1',
      album: { id: 'apple:200', kind: 'compilation' },
    })
  })

  it('falls back to Deezer and YouTube Music songs', async () => {
    h.deezer['/search/track'] = {
      data: [
        {
          id: 9,
          title: 'Song 2',
          duration: 122,
          artist: { id: 5, name: 'Blur' },
          album: { id: 50, title: 'Blur' },
        },
      ],
    }
    expect((await browse.searchSongs('song 2'))[0]).toMatchObject({
      id: 'deezer:9',
      durationMs: 122_000,
      album: { id: 'deezer:50' },
    })
    h.deezer = {}
    h.yt.search = {
      songs: [
        {
          videoId: 'v',
          title: 'Song 2',
          artists: ['Blur'],
          durationSeconds: 122,
          albumId: 'MP1',
          albumTitle: 'Blur',
        },
      ],
    }
    expect((await browse.searchSongs('song 2'))[0]).toMatchObject({
      id: 'youtube:v',
      album: { id: 'youtube:MP1', title: 'Blur' },
    })
  })
})

describe('getArtist', () => {
  it('pages through an Apple discography, one edition per title, newest first', async () => {
    h.apple['/artists/1/albums?limit=100'] = {
      data: [
        ampAlbum('10', 'Parklife', { trackCount: 16 }),
        ampAlbum('15', 'Parklife', { trackCount: 18 }),
      ],
      next: '/v1/catalog/us/artists/1/albums?offset=100',
    }
    h.apple['/artists/1/albums?offset=100'] = {
      data: [ampAlbum('20', 'The Ballad of Darren', { releaseDate: '2023-07-21' })],
    }
    h.apple['/artists/1'] = { data: [{ id: '1', attributes: { name: 'Blur' } }] }
    const res = await browse.getArtist('apple:1')
    expect(res?.artist.name).toBe('Blur')
    expect(res?.albums.map((a) => [a.id, a.trackCount])).toEqual([
      ['apple:20', 16],
      ['apple:15', 18],
    ])
  })

  it('reads Deezer artists, and has nothing for YouTube or unknown ids', async () => {
    h.deezer['/artist/5/albums'] = {
      data: [{ id: 50, title: 'Parklife', release_date: '1994-04-25' }],
    }
    h.deezer['/artist/5'] = { id: 5, name: 'Blur' }
    expect((await browse.getArtist('deezer:5'))?.albums[0]).toMatchObject({
      id: 'deezer:50',
      artistName: 'Blur',
    })
    expect(await browse.getArtist('youtube:UC1')).toBeNull()
    expect(await browse.getArtist('nonsense')).toBeNull()
    h.apple['/artists/404'] = { data: [] }
    expect(await browse.getArtist('apple:404')).toBeNull()
  })
})

describe('getAlbum', () => {
  it('reads Apple, Deezer and YouTube Music albums with their tracks', async () => {
    h.apple['/albums/10'] = {
      data: [
        {
          ...ampAlbum('10', 'Parklife'),
          relationships: {
            artists: { data: [{ id: '1' }] },
            tracks: {
              data: [
                {
                  id: 't1',
                  attributes: { name: 'Girls & Boys', artistName: 'Blur', trackNumber: 1 },
                },
              ],
            },
          },
        },
      ],
    }
    const apple = await browse.getAlbum('apple:10')
    expect(apple?.album).toMatchObject({ artistId: 'apple:1' })
    expect(apple?.tracks[0]).toMatchObject({ id: 'apple:t1', album: { id: 'apple:10' } })

    h.deezer['/album/50'] = {
      id: 50,
      title: 'Parklife',
      artist: { id: 5, name: 'Blur' },
      tracks: {
        data: [
          { id: 1, title: 'Girls & Boys' },
          { id: 2, title: 'Tracy Jacks' },
        ],
      },
    }
    const dz = await browse.getAlbum('deezer:50')
    expect(dz?.tracks.map((t) => [t.trackNumber, t.artistName])).toEqual([
      [1, 'Blur'],
      [2, 'Blur'],
    ])

    h.yt['album MP1'] = {
      title: 'Blur',
      artists: ['Blur'],
      year: '1997',
      tracks: [{ videoId: 'v', title: 'Song 2', artists: [], durationSeconds: 122 }],
    }
    const yt = await browse.getAlbum('youtube:MP1')
    expect(yt?.tracks[0]).toMatchObject({ id: 'youtube:v', artistName: 'Blur', trackNumber: 1 })

    expect(await browse.getAlbum('bad')).toBeNull()
    h.apple['/albums/404'] = { data: [] }
    expect(await browse.getAlbum('apple:404')).toBeNull()
  })
})

describe('finding by name', () => {
  beforeEach(() => {
    h.apple['/search?types=artists,albums'] = {
      results: {
        artists: {
          data: [
            { id: '1', attributes: { name: 'Blur' } },
            { id: '2', attributes: { name: 'Blurry' } },
          ],
        },
        albums: {
          data: [ampAlbum('10', 'Parklife (Remixes)'), ampAlbum('11', 'Parklife (Deluxe Edition)')],
        },
      },
    }
  })

  it('finds the artist with exactly that name', async () => {
    expect((await browse.findArtistByName('blur'))?.id).toBe('apple:1')
    expect(await browse.findArtistByName('Oasis')).toBeNull()
  })

  it('finds an album, accepting a deluxe edition but not a remix album', async () => {
    expect((await browse.findAlbum('Blur', 'Parklife'))?.id).toBe('apple:11')
    expect(await browse.findAlbum('Blur', 'Leisure')).toBeNull()
  })
  it('asks Deezer, then YouTube Music, when Apple answers without a match', async () => {
    h.deezer['/search/album'] = {
      data: [{ id: 77, title: 'Leisure', record_type: 'album', artist: { id: 5, name: 'Blur' } }],
    }
    expect((await browse.findAlbum('Blur', 'Leisure'))?.id).toBe('deezer:77')

    h.yt['search EELS Live at Town Hall --kind albums'] = {
      albums: [
        { browseId: 'MPREb_x', title: 'Live at Town Hall', artists: ['Eels'], type: 'Album' },
      ],
    }
    expect((await browse.findAlbum('EELS', 'Eels With Strings: Live at Town Hall'))?.id).toBe(
      'youtube:MPREb_x',
    )
  })

  it('ignores punctuation, label prefixes and a trailing artist name', async () => {
    const dz = (id: number, title: string, artist = 'The Cranberries') => ({
      id,
      title,
      record_type: 'album',
      artist: { id: 5, name: artist },
    })
    h.deezer['/search/album'] = {
      data: [
        dz(1, "Everybody Else Is Doing It, So Why Can't We?"),
        dz(2, 'Disturbing Tha Peace Presents Bobby Valentino', 'Bobby V.'),
        dz(3, 'The Very Best Of', 'UB40'),
      ],
    }
    expect(
      (await browse.findAlbum('The Cranberries', 'Everybody Else Is Doing It So Why Can’t We'))?.id,
    ).toBe('deezer:1')
    expect((await browse.findAlbum('Bobby V.', 'Bobby Valentino'))?.id).toBe('deezer:2')
    expect((await browse.findAlbum('UB40', 'The Very Best of UB40: 1980–2000'))?.id).toBe(
      'deezer:3',
    )
  })

  it('takes a Various Artists album only under its full title', async () => {
    h.deezer['/search/album'] = {
      data: [
        {
          id: 4,
          title: 'The Princess and the Frog: Tiana and Her Princess Friends',
          record_type: 'album',
          artist: { id: 6, name: 'Various Artists' },
        },
      ],
    }
    expect(await browse.findAlbum('Randy Newman', 'The Princess and the Frog')).toBeNull()
    expect(
      (
        await browse.findAlbum(
          'Randy Newman',
          'The Princess and the Frog: Tiana and Her Princess Friends',
        )
      )?.id,
    ).toBe('deezer:4')
  })

  it('carries on past a service that fails', async () => {
    h.apple['/search?types=artists,albums'] = new Error('500')
    h.deezer['/search/album'] = {
      data: [{ id: 78, title: 'Parklife', record_type: 'album', artist: { id: 5, name: 'Blur' } }],
    }
    expect((await browse.findAlbum('Blur', 'Parklife'))?.id).toBe('deezer:78')
  })
})

describe('artistTopSongs', () => {
  it("uses Apple's top songs, or Deezer's when Apple has none", async () => {
    h.apple['/search?types=artists,albums'] = {
      results: { artists: { data: [{ id: '1', attributes: { name: 'Blur' } }] } },
    }
    h.apple['/artists/1/view/top-songs'] = {
      data: [1, 2, 3, 4].map((i) => ({
        id: `s${i}`,
        attributes: { name: `Song ${i}`, artistName: 'Blur' },
      })),
    }
    expect((await browse.artistTopSongs('Blur')).map((s) => s.id)).toEqual([
      'apple:s1',
      'apple:s2',
      'apple:s3',
    ])

    h.apple['/artists/1/view/top-songs'] = { data: [] }
    h.deezer['/search/artist'] = { data: [{ id: 5, name: 'Blur' }] }
    h.deezer['/artist/5/top'] = { data: [{ id: 9, title: 'Song 2' }] }
    expect(await browse.artistTopSongs('Blur', 1)).toMatchObject([
      { id: 'deezer:9', artistName: 'Blur' },
    ])
  })
})

describe('getBestOf', () => {
  const songs = Array.from({ length: 12 }, (_, i) => `Hit ${i + 1}`)
  const ampSong = (name: string) => ({ id: name, attributes: { name, artistName: 'Blur' } })

  it('reads Apple tracklists in batches, following long ones', async () => {
    h.apple['/artists/1/view/top-songs?limit=25'] = {
      data: songs.slice(0, 6).map(ampSong),
      next: '/v1/catalog/us/artists/1/view/top-songs?offset=25',
    }
    h.apple['/artists/1/view/top-songs?offset=25'] = {
      data: [...songs.slice(6), 'Hit 1 (Remastered)'].map(ampSong),
    }
    const list = Array.from({ length: 26 }, (_, i) => ampAlbum(String(100 + i), `Studio ${i}`))
    h.apple['/artists/1/albums'] = {
      data: [
        ...list,
        ampAlbum('200', 'Best Of'),
        ampAlbum('201', 'Tender - Single', { isSingle: true }),
      ],
    }
    h.apple['/artists/1'] = { data: [{ id: '1', attributes: { name: 'Blur' } }] }
    h.apple['/albums?ids=100,'] = { data: [] }
    // The second batch starts at the 26th album; the single is never read.
    h.apple['/albums?ids=125,200&include=tracks'] = {
      data: [
        {
          ...ampAlbum('200', 'Best Of'),
          relationships: {
            tracks: {
              data: songs.slice(0, 5).map(ampSong),
              next: '/v1/catalog/us/albums/200/tracks?offset=5',
            },
          },
        },
      ],
    }
    h.apple['/albums/200/tracks?offset=5'] = { data: songs.slice(5).map(ampSong) }
    const res = await browse.getBestOf('apple:1')
    expect(res?.topSongs).toHaveLength(12)
    expect(res?.albums).toMatchObject([
      { album: { id: 'apple:200' }, songs: 12, hits: 12, of: 12, missing: [] },
    ])
  })

  it('adds a holiday album, and only looks for one in season', async () => {
    const carols = ['Silent Night', 'Noel', 'Jingle Bells', 'Let It Snow', 'Sleigh Ride']
    h.apple['/artists/2/view/top-songs'] = { data: songs.map(ampSong) }
    h.apple['/artists/2/albums'] = {
      data: [ampAlbum('300', 'Blur Christmas', { trackCount: 5 })],
    }
    h.apple['/artists/2'] = { data: [{ id: '2', attributes: { name: 'Blur' } }] }
    h.apple['/albums?ids=300'] = {
      data: [
        {
          ...ampAlbum('300', 'Blur Christmas'),
          relationships: { tracks: { data: carols.map(ampSong) } },
        },
      ],
    }
    const on = (month: number) => browse.getBestOf('apple:2', new Date(2026, month, 20))
    expect((await on(11))?.seasonal).toMatchObject({ album: { id: 'apple:300' }, songs: 5 })
    h.apple['/albums?ids=300'] = new Error('should not be asked')
    expect((await on(5))?.seasonal).toBeNull()
  })

  it('reads Deezer albums one by one, and has nothing for YouTube', async () => {
    const tracks = songs.map((title, id) => ({ id, title }))
    h.deezer['/artist/5/top'] = { data: tracks }
    h.deezer['/artist/5/albums'] = {
      data: [
        { id: 50, title: 'Parklife', record_type: 'album' },
        { id: 51, title: 'The Best Of', record_type: 'album' },
      ],
    }
    h.deezer['/artist/5'] = { id: 5, name: 'Blur' }
    h.deezer['/album/51/tracks'] = { data: tracks }
    const res = await browse.getBestOf('deezer:5')
    expect(res?.albums.map((a) => a.album.id)).toEqual(['deezer:51'])
    expect(await browse.getBestOf('youtube:UC1')).toBeNull()
  })
})
