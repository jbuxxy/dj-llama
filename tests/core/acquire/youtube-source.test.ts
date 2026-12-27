// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The bridge (python) and yt-dlp are child processes; both are faked here.
const h = vi.hoisted(() => ({
  bridge: vi.fn<(args: string[]) => unknown>(),
  bridgeError: null as null | { stderr: string },
  ytdlp: vi.fn<(args: string[]) => { code: number; stderr?: string; write?: boolean }>(),
  version: 'yt-dlp 2026.11.01',
}))

vi.mock('@/core/catalog/cache', () => ({
  cachedCatalog: (_p: string, _k: string, load: () => unknown) => load(),
}))
vi.mock('node:child_process', () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out: string, err2: string) => void,
  ) => {
    if (args[0] === '--version') return cb(null, `${h.version}\n`, '')
    if (h.bridgeError) return cb(new Error('exit 1'), '', h.bridgeError.stderr)
    const out = h.bridge(args.slice(1))
    cb(null, typeof out === 'string' ? out : JSON.stringify(out), '')
  },
  spawn: (_cmd: string, args: string[]) => {
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill: () => void }
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    const { code, stderr, write = true } = h.ytdlp(args)
    const out = args[args.indexOf('-o') + 1] as string
    void (async () => {
      await new Promise((r) => setImmediate(r))
      if (write) await writeFile(out.replace('%(ext)s', 'm4a'), 'audio')
      if (stderr) proc.stderr.emit('data', stderr)
      proc.emit('close', code)
    })()
    return proc
  },
}))

const { createYoutubeSource } = await import('@/core/acquire/sources/youtube')
const { BotCheckError } = await import('@/core/acquire/resilience')

const video = (videoId: string) => ({
  source: 'youtube' as const,
  tier: 'standard' as const,
  label: '',
  ref: { videos: [{ videoId, title: 'x', artists: ['A'] }] },
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yt-'))
  h.bridge.mockReset()
  h.ytdlp.mockReset().mockReturnValue({ code: 0 })
  h.bridgeError = null
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const song = (over: Record<string, unknown> = {}) => ({
  videoId: 'v1',
  title: 'Song 2',
  artists: ['Blur'],
  durationSeconds: 122,
  albumId: 'MPRE1',
  ...over,
})

describe('YouTube source search', () => {
  it('finds a song, preferring official audio, with punctuation stripped from the query', async () => {
    h.bridge.mockReturnValue({
      songs: [
        song({ videoId: 'mv', videoType: 'MUSIC_VIDEO_TYPE_OMV' }),
        song({ videoId: 'atv', videoType: 'MUSIC_VIDEO_TYPE_ATV' }),
        song({ videoId: 'other', title: 'Beetlebum' }),
      ],
    })
    const src = createYoutubeSource({ gapMs: 0 })
    const [hit] = await src.search({
      kind: 'track',
      artistName: 'Blur',
      title: 'Song 2 (feat. Nobody)',
      durationMs: 122_000,
    } as never)
    expect(h.bridge.mock.calls[0]?.[0]).toEqual(['search', 'Blur Song 2', '--limit', '20'])
    expect(hit).toMatchObject({ source: 'youtube', tier: 'standard' })
    expect(hit?.ref.videos).toMatchObject([{ videoId: 'atv' }])
    expect(await src.deliverable()).toEqual(['standard'])
  })

  it('finds nothing when no song matches', async () => {
    h.bridge.mockReturnValue({ songs: [song({ artists: ['Oasis'] })] })
    expect(
      await createYoutubeSource({ gapMs: 0 }).search({
        kind: 'track',
        artistName: 'Blur',
        title: 'Song 2',
      } as never),
    ).toEqual([])
  })

  it('searches the title alone when the album search buries a song credited to someone else', async () => {
    const paulFrees = song({
      videoId: 'pf',
      title: 'Various Pirates',
      artists: ['Paul Frees'],
      albumTitle: 'Pirates of the Caribbean',
      durationSeconds: 85,
    })
    h.bridge.mockImplementation((args) =>
      args[1] === 'Various Pirates' ? { songs: [paulFrees] } : { songs: [] },
    )
    const [hit] = await createYoutubeSource({ gapMs: 0 }).search({
      kind: 'track',
      artistName: 'George Bruns',
      title: 'Various Pirates',
      albumTitle: 'Pirates of the Caribbean',
      durationMs: 85_000,
    } as never)
    expect(h.bridge.mock.calls.map((c) => c[0][1])).toEqual([
      'George Bruns Various Pirates',
      'Pirates of the Caribbean Various Pirates',
      'Various Pirates',
    ])
    expect(hit?.ref).toMatchObject({ creditedArtist: 'Paul Frees', videos: [{ videoId: 'pf' }] })

    // Wrong length on the same album: still nothing.
    h.bridge.mockImplementation((args) =>
      args[1] === 'Various Pirates'
        ? { songs: [{ ...paulFrees, durationSeconds: 120 }] }
        : { songs: [] },
    )
    expect(
      await createYoutubeSource({ gapMs: 0 }).search({
        kind: 'track',
        artistName: 'George Bruns',
        title: 'Various Pirates',
        albumTitle: 'Pirates of the Caribbean',
        durationMs: 85_000,
      } as never),
    ).toEqual([])
  })

  it('finds an album and lists its playable tracks', async () => {
    h.bridge.mockImplementation((args) =>
      args[0] === 'search'
        ? { albums: [{ browseId: 'MPRE9', title: 'Blur', artists: ['Blur'] }] }
        : {
            title: 'Blur',
            artists: ['Blur'],
            year: '1997',
            coverUrl: 'https://img/blur.jpg',
            tracks: [
              song({ trackNumber: 2 }),
              song({ videoId: null, title: 'Hidden', trackNumber: 3 }),
            ],
          },
    )
    const [hit] = await createYoutubeSource({ gapMs: 0 }).search({
      kind: 'album',
      artistName: 'Blur',
      title: 'Blur',
    } as never)
    expect(hit?.label).toBe('YouTube Music album: Blur (1 tracks)')
    expect(hit?.ref).toMatchObject({ albumTitle: 'Blur', year: '1997' })

    // A wanted song the album doesn't have: no match.
    expect(
      await createYoutubeSource({ gapMs: 0 }).search({
        kind: 'album',
        artistName: 'Blur',
        title: 'Blur',
        wantedTrackTitle: 'Parklife',
      } as never),
    ).toEqual([])
  })

  it('finds no album when the search or its tracks come up empty', async () => {
    h.bridge.mockReturnValueOnce({ albums: [{ browseId: 'x', title: 'Other', artists: ['Blur'] }] })
    const src = createYoutubeSource({ gapMs: 0 })
    expect(await src.search({ kind: 'album', artistName: 'Blur', title: 'Blur' } as never)).toEqual(
      [],
    )
    h.bridge.mockImplementation((args) =>
      args[0] === 'search'
        ? { albums: [{ browseId: 'MPRE9', title: 'Blur', artists: ['Blur'] }] }
        : { title: 'Blur', artists: ['Blur'], tracks: [song({ videoId: null })] },
    )
    expect(await src.search({ kind: 'album', artistName: 'Blur', title: 'Blur' } as never)).toEqual(
      [],
    )
  })

  it('reports bridge errors from its JSON stderr, and bad JSON', async () => {
    h.bridgeError = { stderr: '{"error":"quota exceeded"}' }
    const src = createYoutubeSource({ gapMs: 0 })
    await expect(
      src.search({ kind: 'track', artistName: 'A', title: 'quota' } as never),
    ).rejects.toThrow('YouTube Music: quota exceeded')
    h.bridgeError = null
    h.bridge.mockReturnValue('not json')
    await expect(
      src.search({ kind: 'track', artistName: 'A', title: 'garbled' } as never),
    ).rejects.toThrow(/invalid JSON/)
  })
})

describe('YouTube source download', () => {
  it("downloads a song and fills in its album's details", async () => {
    h.bridge.mockReturnValue({
      title: 'Blur',
      artists: ['Blur'],
      year: '1997',
      coverUrl: 'https://img/full.jpg',
      tracks: [song({ trackNumber: 2 })],
    })
    const progress: number[] = []
    const files = await createYoutubeSource({ gapMs: 0 }).download(
      {
        source: 'youtube',
        tier: 'standard',
        label: '',
        ref: { albumId: 'MPRE1', videos: [{ videoId: 'v1', title: 'Song 2', artists: ['Blur'] }] },
      },
      dir,
      (p) => progress.push(p),
    )
    expect(files).toEqual([
      {
        path: join(dir, '001-v1.m4a'),
        hint: expect.objectContaining({
          title: 'Song 2',
          albumTitle: 'Blur',
          albumArtist: 'Blur',
          trackNumber: 2,
          coverUrl: 'https://img/full.jpg',
          releaseDate: '1997',
        }),
      },
    ])
    expect(progress).toEqual([100])
    expect(h.ytdlp.mock.calls[0]?.[0]).toContain('https://music.youtube.com/watch?v=v1')
  })

  it('reports a yt-dlp failure, and a run that left no file', async () => {
    const candidate = {
      source: 'youtube' as const,
      tier: 'standard' as const,
      label: '',
      ref: { videos: [{ videoId: 'v1', title: 'x', artists: ['A'] }] },
    }
    h.ytdlp.mockReturnValue({ code: 1, stderr: 'line\nERROR: Video unavailable', write: false })
    await expect(createYoutubeSource({ gapMs: 0 }).download(candidate, dir)).rejects.toThrow(
      'yt-dlp failed (1): ERROR: Video unavailable',
    )
    h.ytdlp.mockReturnValue({ code: 0, write: false })
    await expect(createYoutubeSource({ gapMs: 0 }).download(candidate, dir)).rejects.toThrow(
      /no file/,
    )
  })

  it('tells a bot check apart from a bad video', async () => {
    h.ytdlp.mockReturnValue({
      code: 1,
      stderr: 'ERROR: [youtube] v1: Sign in to confirm you’re not a bot. Use --cookies\n',
      write: false,
    })
    const err = await createYoutubeSource({ gapMs: 0 })
      .download(video('v1'), dir)
      .catch((e) => e)
    expect(err).toBeInstanceOf(BotCheckError)
    expect(err.message).toBe('YouTube is asking for a bot check')
  })

  it('downloads one at a time with a pause between, even for two requests', async () => {
    const at: number[] = []
    h.ytdlp.mockImplementation(() => {
      at.push(Date.now())
      return { code: 0 }
    })
    const yt = createYoutubeSource({ gapMs: 60 })
    await Promise.all([yt.download(video('v1'), dir), yt.download(video('v2'), dir)])
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(55)
  })
})

describe('YouTube source connection test', () => {
  it('checks yt-dlp and a search', async () => {
    h.bridge.mockReturnValue({ songs: [] })
    expect(await createYoutubeSource({ gapMs: 0 }).testConnection()).toEqual({
      success: true,
      message: 'yt-dlp yt-dlp 2026.11.01; YouTube Music search OK',
    })
    h.bridgeError = { stderr: 'boom' }
    expect(await createYoutubeSource({ gapMs: 0 }).testConnection()).toMatchObject({
      success: false,
    })
  })
})
