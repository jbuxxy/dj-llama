// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ffprobe and ffmpeg are faked: `probeOut` is what ffprobe prints, and
// `ffmpeg` decides each ffmpeg run's exit code and stderr.
const h = vi.hoisted(() => ({
  probeOut: '' as string | Error,
  ffmpeg: vi.fn<(args: string[]) => { code: number; stderr?: string } | 'spawn-error'>(),
}))

vi.mock('node:child_process', () => ({
  execFile: (_c: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) =>
    h.probeOut instanceof Error ? cb(h.probeOut, '') : cb(null, h.probeOut),
  spawn: (_c: string, args: string[]) => {
    const proc = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill: () => void }
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    const r = h.ffmpeg(args)
    setImmediate(() => {
      if (r === 'spawn-error') return proc.emit('error', new Error('ENOENT'))
      if (r.stderr) proc.stderr.emit('data', r.stderr)
      proc.emit('close', r.code)
    })
    return proc
  },
}))

const io = await import('@/core/acquire/import')

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'import-'))
  h.ffmpeg.mockReset().mockReturnValue({ code: 0 })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe('probe', () => {
  it('reads codec, bitrate, bit depth, length and tags (container tags win)', async () => {
    h.probeOut = JSON.stringify({
      streams: [
        { codec_type: 'video', codec_name: 'mjpeg' },
        {
          codec_type: 'audio',
          codec_name: 'flac',
          sample_fmt: 's32',
          tags: { TITLE: 'stream title', ISRC: 'X' },
        },
      ],
      format: { duration: '122.5', bit_rate: '900000', tags: { TITLE: 'Song 2' } },
    })
    expect(await io.probe('/x.flac')).toEqual({
      codec: 'flac',
      bitrateKbps: 900,
      bitDepth: 24,
      durationMs: 122_500,
      tags: { title: 'Song 2', isrc: 'X' },
    })
  })

  it('rejects unreadable files and files with no audio', async () => {
    h.probeOut = new Error('Invalid data found')
    await expect(io.probe('/x')).rejects.toThrow(/Not a readable audio file/)
    h.probeOut = JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264' }] })
    await expect(io.probe('/x')).rejects.toThrow('File has no audio stream')
    h.probeOut = JSON.stringify({
      streams: [{ codec_type: 'audio', codec_name: 'mp3', sample_fmt: 's16p' }],
      format: {},
    })
    expect(await io.probe('/x')).toMatchObject({
      bitDepth: 16,
      bitrateKbps: undefined,
      durationMs: 0,
    })
  })
})

describe('library paths', () => {
  it('reuses an artist or album folder that differs only in dashes or case', async () => {
    await mkdir(join(dir, 'T‐R‐O‐U‐B‐L‐E', '(2020) EP'), { recursive: true })
    expect(await io.resolveLibraryPath(dir, 'T-R-O-U-B-L-E/(2020) ep/a.flac')).toBe(
      join(dir, 'T‐R‐O‐U‐B‐L‐E', '(2020) EP', 'a.flac'),
    )
    expect(await io.resolveLibraryPath(dir, 'New/(2021) Album/b.flac')).toBe(
      join(dir, 'New', '(2021) Album', 'b.flac'),
    )
  })

  it('moves files into new folders and checks existence', async () => {
    const src = join(dir, 'in.flac')
    await writeFile(src, 'audio')
    const dest = join(dir, 'A', 'B', 'out.flac')
    await io.moveFile(src, dest)
    expect(await io.exists(dest)).toBe(true)
    expect(await io.exists(src)).toBe(false)
    expect(await readFile(dest, 'utf8')).toBe('audio')
  })
})

describe('writeTagged', () => {
  const meta = {
    artistName: 'Blur',
    albumTitle: 'Blur',
    title: 'Song 2',
    trackNumber: 2,
    releaseGroupMbid: 'rg',
    coverUrl: 'https://img/c.jpg',
  }

  it('embeds the cover in an MP3 and reads every input as a local file only', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('jpeg')),
    )
    await io.writeTagged('/in.mp3', '/out.mp3', meta, dir)
    const args = h.ffmpeg.mock.calls[0]?.[0] as string[]
    expect(args.filter((a) => a === '-protocol_whitelist')).toHaveLength(2)
    expect(args).toEqual(expect.arrayContaining(['attached_pic', '-id3v2_version', '3']))
    expect(args).toContain('MusicBrainz Release Group Id=rg')
    expect(await readFile(join(dir, 'cover.jpg'), 'utf8')).toBe('jpeg')
  })

  it('skips a cover that will not download, and MusicBrainz ids in M4A', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    )
    await io.writeTagged('/in.m4a', '/out.m4a', meta, dir)
    const args = h.ffmpeg.mock.calls[0]?.[0] as string[]
    expect(args).not.toContain('attached_pic')
    expect(args.join(' ')).not.toContain('MusicBrainz')
  })

  it('reports an ffmpeg failure', async () => {
    h.ffmpeg.mockReturnValue({ code: 1, stderr: 'warning\nInvalid argument' })
    await expect(
      io.writeTagged('/in.flac', '/out.flac', { ...meta, coverUrl: undefined }, dir),
    ).rejects.toThrow('ffmpeg failed: Invalid argument')
  })
})

describe('decodesCleanly', () => {
  it('passes a clean decode and fails on decoder errors', async () => {
    expect(await io.decodesCleanly('/a.flac')).toEqual({ ok: true })
    h.ffmpeg.mockReturnValue({ code: 0, stderr: 'Error while decoding stream #0:0\nmore' })
    expect(await io.decodesCleanly('/a.flac')).toEqual({
      ok: false,
      reason: 'corrupt or truncated audio (Error while decoding stream #0:0)',
    })
    h.ffmpeg.mockReturnValue('spawn-error')
    expect(await io.decodesCleanly('/a.flac')).toEqual({
      ok: false,
      reason: 'could not run ffmpeg: ENOENT',
    })
  })
})

describe('looksTranscoded', () => {
  const levels = (values: Array<number | '-inf'>) => {
    let i = 0
    h.ffmpeg.mockImplementation(() => ({
      code: 0,
      stderr: `[Parsed_volumedetect_2] mean_volume: ${values[i++]} dB`,
    }))
  }

  it('flags a brick-wall cutoff and passes a gradual roll-off', async () => {
    levels([-40, -42, -45, -48, -88, -100, '-inf'])
    expect(await io.looksTranscoded('/x.flac')).toMatchObject({ suspect: true })
    levels([-40, -43, -47, -52, -58, -63, -70])
    expect(await io.looksTranscoded('/x.flac')).toMatchObject({ suspect: false })
  })

  it("can't judge a track with nothing above 12 kHz, or an unmeasurable one", async () => {
    levels([-80, -90, -95, -100, -110, -120, -120])
    expect(await io.looksTranscoded('/x.flac')).toBeNull()
    h.ffmpeg.mockReturnValue({ code: 1, stderr: 'nothing useful' })
    expect(await io.looksTranscoded('/x.flac')).toBeNull()
  })
})
