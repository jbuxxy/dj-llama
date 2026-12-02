// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  enqueueDownload: vi.fn(),
  updateDownload: vi.fn(async () => {}),
  findOwnedTrack: vi.fn(async () => null),
  upsertLibraryTrack: vi.fn(async () => {}),
  deleteLibraryTrack: vi.fn(async () => {}),
}))
vi.mock('@/db/queries/downloads', () => ({
  ...db,
  MAX_ATTEMPTS: 6,
  claimNextDownload: vi.fn(async () => null),
  requeueInFlightDownloads: vi.fn(async () => 0),
}))
const io = vi.hoisted(() => ({
  probe: vi.fn(),
  writeTagged: vi.fn(async () => {}),
  moveFile: vi.fn(async () => {}),
  exists: vi.fn(async () => false),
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
