// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotCheckError } from '@/core/acquire/resilience'

const db = vi.hoisted(() => ({
  enqueueDownload: vi.fn(),
  updateDownload: vi.fn(async () => {}),
  findOwnedTrack: vi.fn(async () => null),
  hasAlbumFiledUnder: vi.fn(async () => false),
  upsertLibraryTrack: vi.fn(async () => {}),
  deleteLibraryTrack: vi.fn(async () => {}),
}))
vi.mock('@/db/queries/downloads', () => ({
  ...db,
  MAX_ATTEMPTS: 6,
  claimNextDownload: vi.fn(async () => null),
  requeueInFlightDownloads: vi.fn(async () => 0),
}))
const removed = vi.hoisted(() => ({
  isUnmonitored: vi.fn(async (_db: unknown, _song: { matchKey: string }) => false),
  monitorAgain: vi.fn(async () => {}),
  monitorAlbumAgain: vi.fn(async () => {}),
  forgetMissing: vi.fn(async () => {}),
}))
vi.mock('@/db/queries/unmonitored', () => removed)
const io = vi.hoisted(() => ({
  probe: vi.fn(),
  writeTagged: vi.fn(async () => {}),
  moveFile: vi.fn(async () => {}),
  exists: vi.fn(async (p?: string) => !!p?.startsWith('/music/A/B/')),
  resolveLibraryPath: vi.fn(async (root: string, rel: string) => `${root}/${rel}`),
  decodesCleanly: vi.fn(async () => ({ ok: true })),
  looksTranscoded: vi.fn(async () => null),
}))
vi.mock('@/core/acquire/import', async (orig) => ({
  ...(await orig<typeof import('@/core/acquire/import')>()),
  ...io,
}))

import type { QualityRange } from '@/core/acquire/quality'
import type { AcquireSource, SourceCandidate } from '@/core/acquire/types'
import { createDownloader } from '@/core/acquire/worker'

const mine: QualityRange = { minimum: 'standard', preferred: 'standard', maximum: 'lossless' }

function source(
  id: AcquireSource['id'],
  cands: SourceCandidate[],
  deliverable = ['standard', 'high', 'lossless'],
) {
  return {
    id,
    deliverable: vi.fn(async () => deliverable),
    search: vi.fn(async () => cands),
    download: vi.fn(async (c: SourceCandidate) => [
      { path: `/work/${c.label}.mp3`, hint: { title: 'Song' } },
    ]),
    testConnection: vi.fn(),
  } as unknown as AcquireSource & {
    search: ReturnType<typeof vi.fn>
    download: ReturnType<typeof vi.fn>
  }
}
const cand = (
  sourceId: SourceCandidate['source'],
  tier: SourceCandidate['tier'],
  label: string,
): SourceCandidate => ({
  source: sourceId,
  tier,
  label,
  ref: {},
})
const row = (over: Record<string, unknown> = {}) =>
  ({
    id: 1,
    kind: 'track',
    status: 'searching',
    artistName: 'Artist',
    title: 'Song',
    durationMs: 180_000,
    attempts: 1,
    catalog: {},
    ...over,
  }) as never

function downloader(sources: AcquireSource[]) {
  return createDownloader({
    db: {} as never,
    catalog: { resolveRecording: vi.fn(), albumTracks: vi.fn(async () => []) } as never,
    sources: async () => sources,
    range: async () => mine,
    paths: async () => ({ musicRoot: '/music', workRoot: '/tmp/claude-1000/dj-llama-worker-test' }),
    log: () => {},
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  io.probe.mockResolvedValue({ codec: 'mp3', bitrateKbps: 128, durationMs: 180_500, tags: {} })
  io.decodesCleanly.mockResolvedValue({ ok: true })
})

describe('downloader worker', () => {
  it('stops at the first preferred-tier hit (free Deezer 128) without asking later sources', async () => {
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    const slsk = source('soulseek', [cand('soulseek', 'lossless', 'flac')])
    await downloader([deezer, slsk]).processOne(row())
    expect(slsk.search).not.toHaveBeenCalled()
    expect(deezer.download).toHaveBeenCalled()
    expect(io.moveFile).toHaveBeenCalledWith(
      expect.any(String),
      '/music/Artist/Song/Artist_Song_01_Song.mp3',
    )
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'imported' }),
    )
  })

  it('without a preferred hit, takes the closest to preferred (320 over FLAC)', async () => {
    const deezer = source('deezer', [], ['standard'])
    const slsk = source('soulseek', [
      cand('soulseek', 'lossless', 'flac'),
      cand('soulseek', 'high', '320'),
    ])
    await downloader([deezer, slsk]).processOne(row())
    expect(slsk.download.mock.calls[0]?.[0].label).toBe('320')
  })

  it('falls through to the next candidate when a download fails verification', async () => {
    io.probe
      .mockResolvedValueOnce({ codec: 'mp3', bitrateKbps: 128, durationMs: 60_000, tags: {} }) // wrong length
      .mockResolvedValueOnce({ codec: 'mp3', bitrateKbps: 128, durationMs: 180_200, tags: {} })
    const yt = source('youtube', [
      cand('youtube', 'standard', 'bad'),
      cand('youtube', 'standard', 'good'),
    ])
    await downloader([yt]).processOne(row())
    expect(yt.download).toHaveBeenCalledTimes(2)
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'imported' }),
    )
  })

  it('album with no source falls back to queueing the single', async () => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 2 }, created: true })
    const deezer = source('deezer', [])
    await downloader([deezer]).processOne(
      row({
        kind: 'album',
        title: 'Album',
        wantedTrackTitle: 'Song',
        catalog: { song: { artistName: 'Artist', title: 'Song', isrc: 'X1', durationMs: 180_000 } },
      }),
    )
    expect(db.updateDownload).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'not_found' }),
    )
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'track', title: 'Song', isrc: 'X1' }),
    )
  })

  it('never imports a song already in the library', async () => {
    db.findOwnedTrack.mockResolvedValueOnce({ id: 9 } as never)
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    await downloader([deezer]).processOne(row())
    expect(io.moveFile).not.toHaveBeenCalled()
  })

  it('skips the download when the song or the whole album was owned since it was queued', async () => {
    db.findOwnedTrack.mockResolvedValue({ id: 9 } as never)
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    await downloader([deezer]).processOne(row())
    await downloader([deezer]).processOne(
      row({
        kind: 'album',
        title: 'Album',
        catalog: { albumTracks: [{ title: 'A' }, { title: 'B' }] },
      }),
    )
    expect(deezer.search).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'imported', files: [], error: 'Already in the library' }),
    )

    // One track of the album still missing: it goes ahead.
    db.findOwnedTrack
      .mockReset()
      .mockResolvedValueOnce({ id: 9 } as never)
      .mockResolvedValue(null)
    await downloader([deezer]).processOne(
      row({
        kind: 'album',
        title: 'Album',
        catalog: { albumTracks: [{ title: 'A' }, { title: 'B' }] },
      }),
    )
    expect(deezer.search).toHaveBeenCalled()
  })

  it('asks only Soulseek and Usenet for an album no catalog lists', async () => {
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')])
    const yt = source('youtube', [cand('youtube', 'standard', 'yt')])
    const slsk = source('soulseek', [])
    const usenet = source('usenet', [])
    await downloader([deezer, slsk, usenet, yt]).processOne(
      row({ kind: 'album', title: '1994-04-03: Fox Theater', catalog: { uncatalogued: true } }),
    )
    expect(deezer.search).not.toHaveBeenCalled()
    expect(yt.search).not.toHaveBeenCalled()
    expect(slsk.search).toHaveBeenCalledWith(expect.objectContaining({ uncatalogued: true }))
    expect(usenet.search).toHaveBeenCalled()
  })

  it('names an untagged song in an album folder after its file', async () => {
    const slsk = source('soulseek', [cand('soulseek', 'standard', 'live')])
    slsk.download.mockResolvedValue([{ path: '/work/03 - Daughter.mp3' }])
    await downloader([slsk]).processOne(
      row({ kind: 'album', title: 'Live 1994', durationMs: null, catalog: { uncatalogued: true } }),
    )
    expect(io.moveFile).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('Daughter.mp3'),
    )
  })
})

import { libraryAlbumArtist, plainAlbumTitle } from '@/core/acquire/worker'

describe('library naming helpers', () => {
  it('drops Apple\'s " - Single" / " - EP" suffix', () => {
    expect(plainAlbumTitle("Don't Chart (from GTAVI: The Album) - Single")).toBe(
      "Don't Chart (from GTAVI: The Album)",
    )
    expect(plainAlbumTitle('KIARI')).toBe('KIARI')
  })

  it('files collaborations under the requested artist, keeps Various Artists', () => {
    expect(libraryAlbumArtist('Sonsi & STUTS', 'Sonsi')).toBe('Sonsi')
    expect(libraryAlbumArtist('Various Artists', 'BabyNyca')).toBe('Various Artists')
    expect(libraryAlbumArtist('Offset', 'Offset')).toBe('Offset')
    expect(libraryAlbumArtist('Kanye West & JAŸ-Z', 'Rihanna')).toBe('Kanye West & JAŸ-Z')
  })
})

describe('search failures', () => {
  it('a failed source search is a retryable error, not "not found" or a single fallback', async () => {
    const broken = {
      ...source('soulseek', []),
      search: vi.fn(async () => {
        throw new Error('Soulseek search failed (Errored)')
      }),
    } as unknown as AcquireSource
    await downloader([broken]).processOne(
      row({ kind: 'album', title: 'Album', catalog: { song: { artistName: 'A', title: 'S' } } }),
    )
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'failed' }),
    )
    expect(db.enqueueDownload).not.toHaveBeenCalled()
  })
})

describe('automatic failure handling', () => {
  it('keeps searching past copies an upgrade would refuse', async () => {
    const first = source('deezer', [cand('deezer', 'standard', 'same')])
    const second = source('soulseek', [cand('soulseek', 'lossless', 'better')])
    await downloader([first, second]).processOne(
      row({ replacesPath: '/music/A/B/01.flac', catalog: { upgradeFromTier: 'high' } }),
    )
    expect(first.download).not.toHaveBeenCalled()
    expect(second.download.mock.calls[0]?.[0].label).toBe('better')
  })

  it('rejects a corrupt file and blocklists that candidate', async () => {
    io.decodesCleanly.mockResolvedValueOnce({
      ok: false,
      reason: 'corrupt or truncated audio',
    } as never)
    const yt = source('youtube', [
      cand('youtube', 'standard', 'bad'),
      cand('youtube', 'standard', 'good'),
    ])
    await downloader([yt]).processOne(row())
    expect(yt.download).toHaveBeenCalledTimes(2)
    expect(db.updateDownload).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({
        blocklist: expect.arrayContaining([expect.stringContaining('youtube:')]),
      }),
    )
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'imported' }),
    )
  })

  it('never offers an already-blocklisted candidate again', async () => {
    const c1 = { ...cand('youtube', 'standard', 'old'), ref: { videos: [{ videoId: 'A' }] } }
    const c2 = { ...cand('youtube', 'standard', 'new'), ref: { videos: [{ videoId: 'B' }] } }
    const yt = source('youtube', [c1, c2])
    await downloader([yt]).processOne(row({ blocklist: ['youtube:A'] }))
    expect(yt.download.mock.calls[0]?.[0].label).toBe('new')
  })

  it('a bot check pauses the source and keeps the copy for when the pause ends', async () => {
    const yt = source('youtube', [
      cand('youtube', 'standard', 'one'),
      cand('youtube', 'standard', 'two'),
    ])
    yt.download.mockRejectedValue(new BotCheckError('YouTube'))
    const d = downloader([yt])
    db.updateDownload.mockClear()
    await d.processOne(row({ attempts: 9 }))
    expect(yt.download).toHaveBeenCalledTimes(1)
    const patches = db.updateDownload.mock.calls.map((c) => (c as unknown[])[2]) as Array<
      Record<string, unknown>
    >
    expect(patches.some((p) => 'blocklist' in p)).toBe(false)
    expect(patches.at(-1)).toMatchObject({
      status: 'failed',
      error: 'YouTube is asking for a bot check; trying again in a few hours',
    })
    const inHours = (p?: Record<string, unknown>) =>
      Math.round((Number(p?.nextAttemptAt) - Date.now()) / 3_600_000)
    expect(inHours(patches.at(-1))).toBe(6)
    // Another song during the pause is looked for again when it ends, not in a week.
    await d.processOne(row({ attempts: 9 }))
    expect(yt.download).toHaveBeenCalledTimes(1)
    const last = (db.updateDownload.mock.calls.at(-1) as unknown[])[2] as Record<string, unknown>
    expect(last.status).toBe('not_found')
    expect(inHours(last)).toBe(6)
  })

  it('queues the rest of an incomplete album as singles', async () => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 50 }, created: true })
    // Owned after import: only "One"; "Two" never landed.
    db.findOwnedTrack.mockImplementation((async (_db: unknown, w: { matchKey: string }) =>
      w.matchKey.endsWith('::one') && db.upsertLibraryTrack.mock.calls.length > 0
        ? ({ id: 1 } as never)
        : null) as never)
    const dz = source('deezer', [cand('deezer', 'standard', 'album')], ['standard'])
    ;(dz.download as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: '/w/1.mp3', hint: { title: 'One', trackNumber: 1 } },
    ])
    await downloader([dz]).processOne(
      row({
        kind: 'album',
        title: 'Album',
        wantedTrackTitle: 'Two',
        playlistId: 7,
        catalog: {
          song: { artistName: 'Artist', title: 'Two' },
          album: { provider: 'apple', id: 'a', title: 'Album', artistName: 'Artist' },
          albumTracks: [
            { title: 'One', trackNumber: 1, durationMs: 180_000 },
            { title: 'Two', trackNumber: 2, durationMs: 200_000 },
          ],
        },
      }),
    )
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'track', title: 'Two', parentId: 1, playlistId: 7 }),
    )
  })

  it("queues a soundtrack's missing songs under each song's own artist", async () => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 51 }, created: true })
    const dz = source('deezer', [cand('deezer', 'standard', 'album')], ['standard'])
    ;(dz.download as ReturnType<typeof vi.fn>).mockResolvedValue([])
    await downloader([dz]).processOne(
      row({
        kind: 'album',
        artistName: 'Various Artists',
        title: 'Furious 7',
        catalog: {
          album: { provider: 'deezer', id: '9', title: 'Furious 7', artistName: 'Various Artists' },
          albumTracks: [{ title: 'Get Low', artistName: 'Dillon Francis', durationMs: 213_000 }],
        },
      }),
    )
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'track', title: 'Get Low', artistName: 'Dillon Francis' }),
    )
  })
})

import { largerCover } from '@/core/acquire/worker'

describe('songs no catalog lists (karaoke covers, obscure releases)', () => {
  it('queues with the album and cover the playlist gave', async () => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 3 }, created: true })
    const d = createDownloader({
      db: {} as never,
      catalog: { resolveRecording: vi.fn(async () => null), albumTracks: vi.fn() } as never,
      sources: async () => [],
      range: async () => mine,
      paths: async () => null,
      log: () => {},
    })
    await d.planMissingSong({
      artistName: 'Party Tyme',
      title: 'Supalonely (made popular by BENEE) [vocal version]',
      albumTitle: 'Super Hits 37 - Party Tyme (Vocal Versions)',
      coverUrl: 'https://i.scdn.co/image/ab67616d00001e021f714a71',
    })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'track',
        artistName: 'Party Tyme',
        albumTitle: 'Super Hits 37 - Party Tyme (Vocal Versions)',
        catalog: expect.objectContaining({
          playlistCoverUrl: 'https://i.scdn.co/image/ab67616d0000b2731f714a71',
        }),
      }),
    )
  })

  it("tags with the source's album, year and art, falling back to the playlist cover", async () => {
    db.findOwnedTrack.mockResolvedValue(null)
    const yt = source('youtube', [cand('youtube', 'standard', 'yt')], ['standard'])
    yt.download.mockResolvedValueOnce([
      {
        path: '/work/yt.m4a',
        hint: {
          title: 'Song',
          albumTitle: 'Super Hits 37',
          albumArtist: 'Party Tyme',
          releaseDate: '2020',
          trackNumber: 7,
        },
      },
    ])
    io.probe.mockResolvedValue({ codec: 'aac', bitrateKbps: 128, durationMs: 180_500, tags: {} })
    await downloader([yt]).processOne(
      row({ albumTitle: 'Super Hits 37', catalog: { playlistCoverUrl: 'https://cover/640' } }),
    )
    expect(io.writeTagged).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        albumTitle: 'Super Hits 37',
        albumArtist: 'Party Tyme',
        year: '2020',
        trackNumber: 7,
        coverUrl: 'https://cover/640',
      }),
      expect.anything(),
    )
  })

  it('asks Spotify for the 640px cover instead of the 300px one', () => {
    expect(largerCover('https://i.scdn.co/image/ab67616d00001e02abc')).toBe(
      'https://i.scdn.co/image/ab67616d0000b273abc',
    )
    expect(largerCover('https://other/x.jpg')).toBe('https://other/x.jpg')
  })
})

describe('album folder when no catalog knows the song', () => {
  it("uses the file's own album and year tags", async () => {
    db.findOwnedTrack.mockResolvedValue(null)
    io.probe.mockResolvedValue({
      codec: 'mp3',
      bitrateKbps: 320,
      durationMs: 180_500,
      tags: { album: 'Dark Lane Demo Tapes', date: '2020-05-01', track: '10/14' },
    })
    const slsk = source('soulseek', [cand('soulseek', 'standard', 'sk')], ['standard'])
    slsk.download.mockResolvedValueOnce([{ path: '/work/sk.mp3', hint: { trackNumber: 10 } }])
    await downloader([slsk]).processOne(row())
    expect(io.writeTagged).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        albumTitle: 'Dark Lane Demo Tapes',
        year: '2020',
        trackNumber: 10,
      }),
      expect.anything(),
    )
  })

  it('with no album anywhere, files the song as its own single, track 1', async () => {
    db.findOwnedTrack.mockResolvedValue(null)
    const slsk = source('soulseek', [cand('soulseek', 'standard', 'sk')], ['standard'])
    slsk.download.mockResolvedValueOnce([{ path: '/work/sk.mp3', hint: { trackNumber: 10 } }])
    await downloader([slsk]).processOne(row())
    expect(io.writeTagged).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ albumTitle: 'Song', trackNumber: 1 }),
      expect.anything(),
    )
  })
})

describe('upgrades', () => {
  it('only downloads a copy better than the one it replaces', async () => {
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    await downloader([deezer]).processOne(
      row({ replacesPath: '/music/A/B/old.mp3', catalog: { upgradeFromTier: 'standard' } }),
    )
    expect(deezer.download).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'not_found' }),
    )
  })

  it('replaces the old file and skips the "already own it" check', async () => {
    db.findOwnedTrack.mockResolvedValue({ id: 9 } as never)
    io.probe.mockResolvedValue({ codec: 'mp3', bitrateKbps: 320, durationMs: 180_500, tags: {} })
    const slsk = source('soulseek', [cand('soulseek', 'high', 'sk')], ['high'])
    await downloader([slsk]).processOne(
      row({ replacesPath: '/music/A/B/old.mp3', catalog: { upgradeFromTier: 'standard' } }),
    )
    // Same place as the file it replaces (only the extension may change).
    expect(io.moveFile).toHaveBeenCalledWith(expect.any(String), '/music/A/B/old.mp3')
    db.findOwnedTrack.mockResolvedValue(null)
  })
})

describe('downloader planning', () => {
  const albumOf = (over: Record<string, unknown> = {}) => ({
    provider: 'apple',
    id: '1',
    title: 'Parklife',
    artistName: 'Blur',
    upc: '724382975526',
    releaseDate: '1994-04-25',
    isCompilation: false,
    isSingle: false,
    trackCount: 2,
    ...over,
  })
  const tracks = [
    { title: 'Girls & Boys', trackNumber: 1, isrc: 'A1', durationMs: 290_000 },
    { title: 'Tracy Jacks', trackNumber: 2, isrc: 'A2', durationMs: 260_000 },
  ]

  function planner(catalog: Record<string, unknown>) {
    return createDownloader({
      db: {} as never,
      catalog: catalog as never,
      sources: async () => [],
      range: async () => mine,
      paths: async () => null,
      log: () => {},
    })
  }

  beforeEach(() => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 7 }, created: true })
  })

  it("queues a missing song's original album, with the song it was for", async () => {
    const d = planner({
      resolveRecording: vi.fn(async () => ({
        provider: 'apple',
        isrc: 'A1',
        track: { durationMs: 290_000 },
        originalAlbum: albumOf(),
      })),
      albumTracks: vi.fn(async () => tracks),
    })
    expect(
      await d.planMissingSong({ artistName: 'Blur', title: 'Girls & Boys', playlistId: 3 }),
    ).toEqual({ outcome: 'queued', downloadId: 7, kind: 'album' })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'album',
        title: 'Parklife',
        wantedTrackTitle: 'Girls & Boys',
        upc: '724382975526',
        playlistId: 3,
      }),
    )
  })

  it('queues just the song when its album is the single, or nobody knows it', async () => {
    const single = planner({
      resolveRecording: vi.fn(async () => ({
        provider: 'apple',
        isrc: 'S1',
        track: { durationMs: 200_000 },
        originalAlbum: albumOf({ title: 'Song 2 - Single', isSingle: true, trackCount: 1 }),
      })),
      albumTracks: vi.fn(),
    })
    expect(await single.planMissingSong({ artistName: 'Blur', title: 'Song 2' })).toMatchObject({
      outcome: 'queued',
      kind: 'track',
    })
    db.enqueueDownload.mockResolvedValue({ row: { id: 8 }, created: false })
    const unknown = planner({ resolveRecording: vi.fn(async () => null), albumTracks: vi.fn() })
    expect(
      await unknown.planMissingSong({
        artistName: 'Nobody',
        title: 'Demo',
        albumTitle: 'Tape',
        coverUrl: 'https://i.scdn.co/image/ab67616d00001e02abc',
      }),
    ).toEqual({ outcome: 'already-queued', downloadId: 8, kind: 'track' })
    expect(db.enqueueDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        albumTitle: 'Tape',
        catalog: expect.objectContaining({
          playlistCoverUrl: 'https://i.scdn.co/image/ab67616d0000b273abc',
        }),
      }),
    )
  })

  it('does nothing for a song already owned', async () => {
    db.findOwnedTrack.mockResolvedValueOnce({ id: 1 } as never)
    const d = planner({ resolveRecording: vi.fn(async () => null), albumTracks: vi.fn() })
    expect(await d.planMissingSong({ artistName: 'Blur', title: 'Song 2' })).toEqual({
      outcome: 'owned',
    })
  })

  // createCatalog's findAlbum: each provider's search, filtered by `pick`.
  const byTitle = (search: (a: string, t: string) => Promise<unknown[]>) => ({
    findAlbum: vi.fn(async (a: string, t: string, pick: (x: never[]) => unknown) =>
      pick((await search(a, t)) as never[]),
    ),
  })

  it('finds an album by title, and skips one fully owned', async () => {
    const d = planner({
      ...byTitle(async () => [albumOf()]),
      albumTracks: vi.fn(async () => tracks),
    })
    expect(
      await d.planAlbumByTitle({ artistName: 'Blur', title: 'Parklife', requestId: 4 }),
    ).toEqual({ outcome: 'queued', downloadId: 7, albumTitle: 'Parklife' })

    db.findOwnedTrack.mockResolvedValue({ id: 1 } as never)
    expect(await d.planCatalogAlbum(albumOf() as never, {})).toEqual({
      outcome: 'owned',
      albumTitle: 'Parklife',
    })
    db.findOwnedTrack.mockResolvedValue(null)

    const none = planner({ ...byTitle(async () => []), albumTracks: vi.fn(async () => []) })
    expect(await none.planCatalogAlbum(albumOf() as never, {})).toEqual({ outcome: 'unknown' })
  })

  it('tries the title after a colon: "Eels With Strings: Live at Town Hall"', async () => {
    const search = vi.fn(async (_a: string, t: string) =>
      t === 'Live at Town Hall'
        ? [albumOf({ title: 'Live at Town Hall', artistName: 'Eels' })]
        : [],
    )
    const d = planner({ ...byTitle(search), albumTracks: vi.fn(async () => tracks) })
    expect(
      await d.planAlbumByTitle({
        artistName: 'Eels',
        title: 'Eels With Strings: Live at Town Hall',
      }),
    ).toMatchObject({ outcome: 'queued', albumTitle: 'Live at Town Hall' })
  })

  it('queues the albums inside a bundle, and leaves unlisted ones to Soulseek and Usenet', async () => {
    const search = vi.fn(async (_a: string, t: string) =>
      t === 'Hot Fuss' ? [albumOf({ title: 'Hot Fuss', artistName: 'The Killers' })] : [],
    )
    const d = planner({ ...byTitle(search), albumTracks: vi.fn(async () => tracks) })
    expect(
      await d.planAlbumByTitle({ artistName: 'The Killers', title: 'Hot Fuss / Sawdust' }),
    ).toMatchObject({ outcome: 'queued', albumTitle: 'Hot Fuss / Sawdust' })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: 'Hot Fuss', kind: 'album' }),
    )
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'Sawdust',
        kind: 'album',
        catalog: { uncatalogued: true },
      }),
    )

    // Owned throughout: nothing queued.
    db.findOwnedTrack.mockResolvedValue({ id: 1 } as never)
    db.enqueueDownload.mockClear()
    const owned = planner({
      ...byTitle(async (_a, t) =>
        t.length === 1 ? [albumOf({ title: t, artistName: 'The Killers' })] : [],
      ),
      albumTracks: vi.fn(async () => tracks),
    })
    expect(
      await owned.planAlbumByTitle({ artistName: 'The Killers', title: '2 for 1: A + B' }),
    ).toEqual({ outcome: 'owned' })
    db.findOwnedTrack.mockResolvedValue(null)
  })

  it('hands an album no catalog lists to the file-sharing sources', async () => {
    const d = planner({ ...byTitle(async () => []) })
    expect(
      await d.planAlbumByTitle({
        artistName: 'Pearl Jam',
        title: '1994-04-03: Fox Theater, Atlanta, GA, USA',
        requestId: 9,
      }),
    ).toEqual({
      outcome: 'queued',
      downloadId: 7,
      albumTitle: '1994-04-03: Fox Theater, Atlanta, GA, USA',
    })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requestId: 9, catalog: { uncatalogued: true } }),
    )
  })

  it("fetches a listed album by name when its tracklist won't load", async () => {
    const d = planner({
      ...byTitle(async () => [albumOf({ title: 'Parklife', artistName: 'Blur' })]),
      albumTracks: vi.fn(async () => []),
    })
    expect(await d.planAlbumByTitle({ artistName: 'Blur', title: 'Parklife' })).toMatchObject({
      outcome: 'queued',
    })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: 'Parklife', catalog: { uncatalogued: true } }),
    )
  })

  it('queues an upgrade that remembers how the old file was tagged', async () => {
    const d = planner({})
    expect(
      await d.planUpgrade({
        path: '/music/Blur/a.mp3',
        artistName: 'Blur',
        title: 'Song 2',
        albumTitle: 'Blur',
        trackNumber: 2,
        releaseYear: 1997,
        qualityTier: 'standard',
      }),
    ).toEqual({ created: true, downloadId: 7 })
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        replacesPath: '/music/Blur/a.mp3',
        releaseDate: '1997',
        catalog: expect.objectContaining({
          upgradeFromTier: 'standard',
          library: expect.objectContaining({ trackNumber: 2, releaseYear: 1997 }),
        }),
      }),
    )
  })
})

describe('downloader import checks', () => {
  it('counts a fake-lossless file as the lossy file it is', async () => {
    io.probe.mockResolvedValue({ codec: 'flac', bitDepth: 16, durationMs: 180_000, tags: {} })
    io.looksTranscoded.mockResolvedValueOnce({ suspect: true, levels: [] } as never)
    const slsk = source('soulseek', [cand('soulseek', 'lossless', 'fake')])
    await downloader([slsk]).processOne(row())
    expect(db.upsertLibraryTrack).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ qualityTier: 'standard', suspectTranscode: true }),
    )
  })

  it("doesn't overwrite a file already at the destination", async () => {
    io.exists.mockResolvedValueOnce(true)
    const deezer = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    await downloader([deezer]).processOne(row())
    expect(io.moveFile).not.toHaveBeenCalled()
  })
})

/** The patch passed to the last updateDownload call. */
const lastPatch = () =>
  (db.updateDownload.mock.calls.at(-1) as unknown[] | undefined)?.[2] as Record<string, unknown>

describe('a soundtrack credited to its biggest names', () => {
  const singers = ['Olivia Rodrigo', 'Rachel Zegler', 'Billy Strings', 'Molly Tuttle']
  const credit = 'Olivia Rodrigo & Rachel Zegler'
  const run = async (landed = singers) => {
    db.upsertLibraryTrack.mockClear()
    db.enqueueDownload.mockClear().mockResolvedValue({ row: { id: 2 }, created: true })
    db.findOwnedTrack.mockImplementation((async (_db: unknown, w: { matchKey: string }) =>
      landed.some((s) => w.matchKey.endsWith(`::by ${s.toLowerCase()}`)) &&
      db.upsertLibraryTrack.mock.calls.length === landed.length
        ? { id: 9 }
        : null) as never)
    const dz = source('deezer', [cand('deezer', 'standard', 'dz')])
    dz.download.mockResolvedValue(
      landed.map((s) => ({ path: `/w/${s}.mp3`, hint: { title: `By ${s}`, artistName: s } })),
    )
    const title = 'The Film (Music From & Inspired By)'
    await downloader([dz]).processOne(
      row({
        kind: 'album',
        artistName: credit,
        title,
        catalog: {
          album: { provider: 'apple', id: 'a', title, artistName: credit },
          albumTracks: singers.map((artistName, i) => ({
            title: `By ${artistName}`,
            artistName,
            trackNumber: i + 1,
            durationMs: 180_000,
          })),
        },
      }),
    )
    db.findOwnedTrack.mockReset().mockResolvedValue(null)
    return db.upsertLibraryTrack.mock.calls as unknown as [
      unknown,
      { path: string; albumArtist: string; artistName: string },
    ][]
  }

  it('is filed under Various Artists, each song keeping its own artist', async () => {
    const calls = await run()
    expect(calls.map((c) => c[1].albumArtist)).toEqual(singers.map(() => 'Various Artists'))
    expect(calls.map((c) => c[1].artistName)).toEqual(singers)
    expect(calls[0]?.[1].path).toContain('/Various Artists/')
  })

  it('sends its missing songs to the same place', async () => {
    await run(singers.slice(0, 3))
    expect(db.enqueueDownload).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'By Molly Tuttle',
        catalog: expect.objectContaining({
          library: expect.objectContaining({ albumArtist: 'Various Artists' }),
        }),
      }),
    )
  })

  it('stays where it is when the library already has it under that credit', async () => {
    db.hasAlbumFiledUnder.mockResolvedValue(true)
    const calls = await run()
    db.hasAlbumFiledUnder.mockResolvedValue(false)
    expect(calls[0]?.[1].albumArtist).toBe(credit)
  })
})

describe('an album with a song already owned as a single', () => {
  // The library has "One" as a single, not on the album.
  const ownedAsSingle = (async (_db: unknown, w: { matchKey: string; onAlbum?: string }) =>
    w.matchKey.endsWith('::one') && !w.onAlbum ? { id: 9 } : null) as never
  const run = async (over: Record<string, unknown> = {}, catalog = {}, names = ['One', 'Two']) => {
    db.findOwnedTrack.mockImplementation(ownedAsSingle)
    db.enqueueDownload.mockResolvedValue({ row: { id: 2 }, created: true })
    const dz = source('deezer', [cand('deezer', 'standard', 'dz')])
    dz.download.mockResolvedValue(names.map((n) => ({ path: `/w/${n}.mp3`, hint: { title: n } })))
    await downloader([dz]).processOne(
      row({
        kind: 'album',
        title: 'Album',
        catalog: {
          albumTracks: names.map((title, i) => ({
            title,
            trackNumber: i + 1,
            durationMs: 180_000,
          })),
          ...catalog,
        },
        ...over,
      }),
    )
    db.findOwnedTrack.mockReset().mockResolvedValue(null)
    return (db.upsertLibraryTrack.mock.calls as unknown as [unknown, { title: string }][]).map(
      (c) => c[1].title,
    )
  }

  it('comes complete when the album was requested, and keeps the single', async () => {
    expect(await run()).toEqual(['One', 'Two'])
    expect(db.deleteLibraryTrack).not.toHaveBeenCalled()
  })

  it('comes complete when a playlist or song request led to it', async () => {
    const album = { provider: 'apple', id: 'a', title: 'Album', artistName: 'Artist' }
    const song = { artistName: 'Artist', title: 'Two' }
    expect(await run({ wantedTrackTitle: 'Two' }, { album, song })).toEqual(['One', 'Two'])
  })

  it('still skips it on a hits collection fetched for one song', async () => {
    const album = { provider: 'apple', id: 'a', title: 'Greatest Hits', artistName: 'Artist' }
    expect(await run({ wantedTrackTitle: 'Two' }, { album })).toEqual(['Two'])
  })

  it('queues a song it could not get for its place on the album, single or not', async () => {
    db.enqueueDownload.mockClear()
    db.findOwnedTrack.mockImplementation(ownedAsSingle)
    db.enqueueDownload.mockResolvedValue({ row: { id: 2 }, created: true })
    const dz = source('deezer', [cand('deezer', 'standard', 'dz')])
    dz.download.mockResolvedValue([{ path: '/w/2.mp3', hint: { title: 'Two' } }])
    const albumTracks = ['One', 'Two'].map((title, i) => ({ title, trackNumber: i + 1 }))
    await downloader([dz]).processOne(
      row({ kind: 'album', title: 'Album', catalog: { albumTracks } }),
    )
    const queued = (db.enqueueDownload.mock.calls as unknown as [unknown, never][]).map((c) => c[1])
    expect(queued).toContainEqual(
      expect.objectContaining({
        title: 'One',
        catalog: expect.objectContaining({
          fillsAlbum: 'Album',
          library: { albumTitle: 'Album', trackNumber: 1, discNumber: undefined },
        }),
      }),
    )
    // And that song is not waved off because the single is owned.
    db.upsertLibraryTrack.mockClear()
    dz.download.mockResolvedValue([{ path: '/w/1.mp3', hint: { title: 'One', trackNumber: 9 } }])
    await downloader([dz]).processOne(
      row({
        title: 'One',
        catalog: { fillsAlbum: 'Album', library: { albumTitle: 'Album', trackNumber: 1 } },
      }),
    )
    expect(db.upsertLibraryTrack).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: 'One', albumTitle: 'Album', trackNumber: 1 }),
    )
    db.findOwnedTrack.mockReset().mockResolvedValue(null)
  })

  it('does not fetch a requested single again', async () => {
    expect(await run({}, { album: { title: 'Album', isSingle: true } }, ['One'])).toEqual([])
  })
})

describe('the wrong album under a similar name', () => {
  it('rejects a release whose songs are mostly not on the tracklist', async () => {
    const nzb = source('usenet', [cand('usenet', 'lossless', 'Finding Nemo OST')])
    ;(nzb.download as ReturnType<typeof vi.fn>).mockResolvedValue(
      ['Nemo Egg', 'Wow', 'Field Trip', 'Big Blue World'].map((title, i) => ({
        path: `/w/${i}.flac`,
        hint: { title },
      })),
    )
    await downloader([nzb]).processOne(
      row({
        kind: 'album',
        title: 'Finding Nemo: The Musical',
        catalog: {
          albumTracks: [
            'Big Blue World',
            'Fish Are Friends',
            'In the Big Blue World',
            'Just Keep Swimming',
          ].map((title) => ({ title })),
        },
      }),
    )
    expect(io.moveFile).not.toHaveBeenCalled()
    expect(lastPatch()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/only 1 of 4 songs are on this album's tracklist/),
    })
  })
})

describe('an album whose title carries the label its songs lack', () => {
  const run = async (album: string, listed: string, inFile: string, durationMs = 180_000) => {
    io.probe.mockResolvedValue({ codec: 'flac', bitDepth: 16, durationMs, tags: {} })
    const nzb = source('usenet', [cand('usenet', 'lossless', 'nzb')])
    const names = ['Raid', 'Eye', 'Curls']
    nzb.download.mockResolvedValue(
      names.map((n, i) => ({ path: `/w/${i}.flac`, hint: { title: n + inFile } })),
    )
    await downloader([nzb]).processOne(
      row({
        kind: 'album',
        title: album,
        catalog: {
          albumTracks: names.map((n, i) => ({
            title: n + listed,
            trackNumber: i + 1,
            durationMs: 180_000,
          })),
        },
      }),
    )
    return lastPatch()
  }

  it('accepts it, whichever side has the label', async () => {
    expect(await run('Madvillainy Instrumentals', '', ' (Instrumental)')).toMatchObject({
      status: 'imported',
    })
    expect(await run('Truth: The Ultimate Mixes', ' [The Ultimate Mix]', '')).toMatchObject({
      status: 'imported',
    })
  })

  it('still rejects instrumentals for the vocal album, and wrong lengths', async () => {
    const wrong = { status: 'failed', error: expect.stringMatching(/only 0 of 3 songs/) }
    expect(await run('Madvillainy', '', ' (Instrumental)')).toMatchObject(wrong)
    expect(await run('Madvillainy Instrumentals', '', ' (Instrumental)', 240_000)).toMatchObject(
      wrong,
    )
  })
})

describe('a song found on its album under another credit', () => {
  it("is filed under the source's artist, not the row's", async () => {
    const yt = source('youtube', [
      { ...cand('youtube', 'standard', 'yt'), ref: { creditedArtist: 'Don Rickles' } },
    ])
    await downloader([yt]).processOne(
      row({ artistName: 'Richard M. Sherman', title: 'Hot Potato' }),
    )
    expect(io.moveFile).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringMatching(/^\/music\/Don Rickles\//),
    )
  })
})

describe('a result picked by hand', () => {
  it('downloads only that result, without searching or the length check', async () => {
    // 4 minutes against an expected 3: an automatic match would reject it.
    io.probe.mockResolvedValue({ codec: 'mp3', bitrateKbps: 128, durationMs: 240_000, tags: {} })
    const picked = cand('youtube', 'standard', 'picked')
    const yt = source('youtube', [cand('youtube', 'standard', 'auto')])
    await downloader([yt]).processOne(row({ catalog: { manualPick: picked, album: null } }))
    expect(yt.search).not.toHaveBeenCalled()
    expect(yt.download.mock.calls[0]?.[0].label).toBe('picked')
    const last = lastPatch()
    expect(last).toMatchObject({ status: 'imported' })
    expect(last.catalog).not.toHaveProperty('manualPick')
  })

  it('when the pick fails, says so and lets the automatic search take over', async () => {
    const yt = source('youtube', [])
    yt.download.mockRejectedValueOnce(new Error('video unavailable'))
    await downloader([yt]).processOne(
      row({ catalog: { manualPick: cand('youtube', 'standard', 'picked') } }),
    )
    const last = lastPatch()
    expect(last).toMatchObject({
      status: 'failed',
      error: 'Your choice failed: video unavailable',
      nextAttemptAt: expect.any(Date),
    })
    expect(last.catalog).toEqual({})
  })

  it('fails clearly when the picked source has since been turned off', async () => {
    await downloader([]).processOne(
      row({ catalog: { manualPick: cand('usenet', 'lossless', 'nzb') } }),
    )
    expect(lastPatch()).toMatchObject({
      status: 'failed',
      error: 'Your choice failed: usenet is turned off',
    })
  })
})

describe('songs deleted on purpose', () => {
  const tracks = ['One', 'Two'].map((title, i) => ({
    title,
    artistName: 'Artist',
    trackNumber: i + 1,
    durationMs: 180_000,
  }))
  const album = { provider: 'apple', id: '1', title: 'Record', artistName: 'Artist' }
  const plan = () =>
    createDownloader({
      db: {} as never,
      catalog: {
        resolveRecording: vi.fn(async () => null),
        albumTracks: vi.fn(async () => tracks),
      } as never,
      sources: async () => [],
      range: async () => mine,
      paths: async () => null,
      log: () => {},
    })
  beforeEach(() => {
    db.enqueueDownload.mockResolvedValue({ row: { id: 9 }, created: true })
    removed.isUnmonitored.mockResolvedValue(true)
  })
  afterEach(() => {
    removed.isUnmonitored.mockResolvedValue(false)
  })

  it('are skipped by playlists, but fetched when someone asks', async () => {
    const song = { artistName: 'Artist', title: 'One' }
    expect(await plan().planMissingSong(song)).toEqual({ outcome: 'unmonitored' })
    expect(db.enqueueDownload).not.toHaveBeenCalled()
    expect((await plan().planMissingSong({ ...song, requestId: 3 })).outcome).toBe('queued')
    expect(removed.monitorAgain).toHaveBeenCalledTimes(1)
  })

  it('keep a followed artist from bringing the album back, but not a request', async () => {
    expect((await plan().planCatalogAlbum(album as never, {})).outcome).toBe('unmonitored')
    expect(db.enqueueDownload).not.toHaveBeenCalled()
    const asked = await plan().planCatalogAlbum(album as never, { again: true })
    expect(asked.outcome).toBe('queued')
    expect(removed.monitorAgain).toHaveBeenCalledTimes(2)
  })

  it('are left out when the rest of their album downloads', async () => {
    removed.isUnmonitored.mockImplementation(async (_db, s) => s.matchKey.endsWith('two'))
    const src = source('deezer', [cand('deezer', 'standard', 'dz')], ['standard'])
    src.download.mockResolvedValue([
      { path: '/work/1.mp3', hint: { title: 'One', trackNumber: 1 } },
      { path: '/work/2.mp3', hint: { title: 'Two', trackNumber: 2 } },
    ])
    db.findOwnedTrack.mockResolvedValue(null)
    await downloader([src]).processOne(
      row({ kind: 'album', title: 'Record', catalog: { album, albumTracks: tracks } }),
    )
    expect(io.moveFile).toHaveBeenCalledTimes(1)
  })

  it('stop a download that was already waiting', async () => {
    const src = source('deezer', [cand('deezer', 'standard', 'dz')])
    await downloader([src]).processOne(row())
    expect(src.search).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenLastCalledWith(
      expect.anything(),
      1,
      expect.objectContaining({ status: 'failed', error: 'Cancelled', nextAttemptAt: null }),
    )
  })
})

describe('while a drive is offline', () => {
  const lost = { id: 5, missingSince: new Date() }
  const song = { artistName: 'Artist', title: 'One' }
  const album = { provider: 'apple', id: '1', title: 'Record', artistName: 'Artist' }
  const catalog = {
    resolveRecording: vi.fn(async () => null),
    albumTracks: vi.fn(async () => [{ title: 'One', artistName: 'Artist', trackNumber: 1 }]),
  }
  const make = (
    sources: AcquireSource[],
    trouble: { kind: 'folder' | 'drive'; reason: string } | null,
  ) =>
    createDownloader({
      db: {} as never,
      catalog: catalog as never,
      sources: async () => sources,
      range: async () => mine,
      paths: async () => ({
        musicRoot: '/music',
        workRoot: '/tmp/claude-1000/dj-llama-worker-test',
      }),
      trouble: async () => trouble,
      log: () => {},
    })
  const paused = expect.objectContaining({
    status: 'failed',
    error: expect.stringContaining('Paused:'),
    nextAttemptAt: expect.any(Date),
  })
  const offline = { kind: 'drive' as const, reason: 'Is a drive offline?' }
  afterEach(() => {
    db.findOwnedTrack.mockResolvedValue(null)
  })

  it('nobody downloads a missing song by asking for it', async () => {
    db.findOwnedTrack.mockResolvedValue(lost as never)
    const d = make([], null)
    const owned = { outcome: 'owned', missing: true }
    expect(await d.planMissingSong(song)).toMatchObject(owned)
    expect(await d.planMissingSong({ ...song, requestId: 3 })).toMatchObject(owned)
    expect(await d.planCatalogAlbum(album as never, {})).toMatchObject(owned)
    expect(await d.planCatalogAlbum(album as never, { again: true })).toMatchObject(owned)
    expect(db.enqueueDownload).not.toHaveBeenCalled()
    expect(removed.forgetMissing).not.toHaveBeenCalled()
  })

  it('automatic downloads wait; requested ones run, unless the folder is out of reach', async () => {
    const src = source('deezer', [cand('deezer', 'standard', 'dz')])
    await make([src], offline).processOne(row({ requestId: null }))
    expect(src.search).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenLastCalledWith(expect.anything(), 1, paused)
    await make([src], offline).processOne(row({ requestId: 3 }))
    expect(src.search).toHaveBeenCalledTimes(1)
    await make([src], { ...offline, kind: 'folder' }).processOne(row({ requestId: 3 }))
    expect(src.search).toHaveBeenCalledTimes(1)
  })

  it('an upgrade never replaces a file it cannot find', async () => {
    const src = source('soulseek', [cand('soulseek', 'high', 'sk')], ['high'])
    const upgrade = { replacesPath: '/music/A/B/old.mp3', catalog: { upgradeFromTier: 'standard' } }
    io.exists.mockResolvedValueOnce(false)
    await make([src], null).processOne(row(upgrade))
    expect(src.download).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenLastCalledWith(expect.anything(), 1, paused)

    // The drive drops while the better copy downloads.
    io.probe.mockResolvedValue({ codec: 'mp3', bitrateKbps: 320, durationMs: 180_500, tags: {} })
    io.exists.mockResolvedValueOnce(true).mockResolvedValue(false)
    await make([src], null).processOne(row(upgrade))
    expect(src.download).toHaveBeenCalledTimes(1)
    expect(io.moveFile).not.toHaveBeenCalled()
    expect(db.deleteLibraryTrack).not.toHaveBeenCalled()
    expect(db.updateDownload).toHaveBeenLastCalledWith(expect.anything(), 1, paused)
  })
})
