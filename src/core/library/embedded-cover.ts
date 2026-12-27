import { spawn } from 'node:child_process'
import PQueue from 'p-queue'
import { localInput } from '@/core/acquire/import'

// The cover inside a music file, as a small JPEG. Read when asked for: the
// pages that show one keep it in the browser.

const TIMEOUT_MS = 15_000
const MAX_BYTES = 2_000_000
// A page can ask for dozens at once, on the machine that also runs Plex.
const reads = new PQueue({ concurrency: 3 })

/** Null when the file has no cover, or it can't be read. */
export const embeddedCover = (path: string): Promise<Buffer | null> => reads.add(() => read(path))

function read(path: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const proc = spawn(
      'ffmpeg',
      [
        ...['-v', 'error', '-nostdin', ...localInput(path)],
        ...['-an', '-map', '0:v:0', '-frames:v', '1'],
        ...['-vf', 'scale=240:240:force_original_aspect_ratio=decrease'],
        ...['-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'],
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => proc.kill('SIGKILL'), TIMEOUT_MS)
    proc.stdout.on('data', (d: Buffer) => {
      size += d.length
      if (size > MAX_BYTES) proc.kill('SIGKILL')
      else chunks.push(d)
    })
    proc.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0 && size > 0 ? Buffer.concat(chunks) : null)
    })
  })
}
