// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createManualSearch } from '@/core/acquire/manual-search'
import { browseCandidates } from '@/core/acquire/sources/slskd'
import { pickSong } from '@/core/acquire/sources/usenet'
import { createYoutubeSource } from '@/core/acquire/sources/youtube'
import type { AcquireSource, SourceCandidate } from '@/core/acquire/types'

const c = (source: SourceCandidate['source'], label: string): SourceCandidate => ({
  source,
  tier: 'standard',
  label,
  ref: { secret: label },
})
const src = (id: SourceCandidate['source'], browse?: AcquireSource['browse']) =>
  ({ id, browse, fromLink: vi.fn(async () => null) }) as unknown as AcquireSource

const query = { kind: 'track' as const, artistName: 'A', title: 'T' }

describe('manual search', () => {
  it('asks every source, reports the ones that fail, and hides download details', async () => {
    const m = createManualSearch({
      sources: async () => [
        src('deezer', async () => [c('deezer', 'dz')]),
        src('soulseek', async () => {
          throw new Error('slskd down')
        }),
        src('usenet'),
      ],
    })
    const res = await m.search(7, query)
    expect(res.results.map((r) => r.label)).toEqual(['dz'])
    expect(res.results[0]).not.toHaveProperty('ref')
    expect(res.errors).toEqual({ soulseek: 'slskd down' })
  })

  it('hands back exactly what a source returned, for that download only, until it expires', async () => {
    let now = 0
    const m = createManualSearch({
      sources: async () => [src('deezer', async () => [c('deezer', 'dz')])],
      now: () => now,
    })
    const { results } = await m.search(7, query)
    const id = results[0]?.id as string
    expect(m.take(8, id)).toBeNull()
    expect(m.take(7, id)?.ref).toEqual({ secret: 'dz' })
    expect(m.take(7, 'not-an-id')).toBeNull()
    now = 31 * 60_000
    expect(m.take(7, id)).toBeNull()
  })

  it('a new search replaces the last one for that download', async () => {
    const m = createManualSearch({
      sources: async () => [src('deezer', async () => [c('deezer', 'dz')])],
    })
    const first = (await m.search(7, query)).results[0]?.id as string
    await m.search(7, query)
    expect(m.take(7, first)).toBeNull()
  })

  it('a link goes to the source that recognises it', async () => {
    const yt = src('youtube')
    ;(yt.fromLink as ReturnType<typeof vi.fn>).mockResolvedValueOnce(c('youtube', 'video'))
    const m = createManualSearch({ sources: async () => [src('deezer'), yt] })
    expect((await m.fromLink('https://youtu.be/abcdefghijk', 'track')).label).toBe('video')
    await expect(m.fromLink('https://example.com/x', 'track')).rejects.toThrow(/YouTube/)
  })
})

describe('YouTube links', () => {
  const yt = createYoutubeSource()
  it('accepts a video by id only', async () => {
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x',
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
    ]) {
      const got = await yt.fromLink?.(url, 'track')
      expect(got?.ref).toEqual({ videos: [{ videoId: 'dQw4w9WgXcQ', title: '', artists: [] }] })
    }
  })
  it('refuses anything that is not a plain video id, and ignores other sites', async () => {
    await expect(
      yt.fromLink?.('https://www.youtube.com/watch?v=--exec=rm', 'track'),
    ).rejects.toThrow(/video/)
    await expect(yt.fromLink?.('https://youtu.be/dQw4w9WgXcQ', 'album')).rejects.toThrow(/album/)
    expect(await yt.fromLink?.('https://example.com/watch?v=dQw4w9WgXcQ', 'track')).toBeNull()
  })
})

describe('Soulseek browse', () => {
  const responses = [
    {
      username: 'fast',
      hasFreeUploadSlot: true,
      uploadSpeed: 10,
      queueLength: 0,
      files: [
        { filename: '@@x\\Music\\A\\Album\\01 One.flac', size: 30e6, length: 200 },
        { filename: '@@x\\Music\\A\\Album\\02 Two.flac', size: 30e6, length: 210 },
        { filename: '@@x\\Music\\A\\Album\\cover.jpg', size: 1e5 },
      ],
    },
  ]
  it('lists every audio file for a song, whatever it is called', () => {
    const got = browseCandidates(responses, 'track')
    expect(got.map((g) => g.detail?.title)).toEqual(['01 One.flac', '02 Two.flac'])
    expect(got[0]?.detail).toMatchObject({ albumTitle: 'Album', durationMs: 200_000 })
  })
  it('groups a folder into one album result', () => {
    const [album] = browseCandidates(responses, 'album')
    expect(album?.detail).toMatchObject({ title: 'Album', fileCount: 2 })
    expect(album?.ref.files).toHaveLength(2)
  })
})

describe('Usenet: one song out of an album release', () => {
  const files = [
    '/dl/Kanye_West-Graduation/01-kanye_west-good_morning.flac',
    '/dl/Kanye_West-Graduation/04-kanye_west-stronger.flac',
    '/dl/Kanye_West-Graduation/05 - Kanye West - I Wonder.flac',
  ]
  it('keeps the file that is the song', () => {
    expect(pickSong(files, 'Stronger', 'Kanye West')).toEqual([files[1]])
    expect(pickSong(files, 'I Wonder', 'Kanye West')).toEqual([files[2]])
    expect(pickSong(files, 'Flashing Lights', 'Kanye West')).toEqual([])
  })
})
