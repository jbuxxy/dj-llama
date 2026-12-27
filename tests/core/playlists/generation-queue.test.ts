// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createGenerationQueue } from '@/core/playlists/generation-queue'

function setup() {
  const off = new Set<number>()
  const ran: number[] = []
  let release = () => {}
  const queue = createGenerationQueue({
    isEnabled: async (id) => !off.has(id),
    generate: async (id) => {
      ran.push(id)
      if (id === 99) await new Promise<void>((r) => (release = r))
      if (id === 13) throw new Error('Plex is down')
    },
  })
  return { off, ran, queue, release: () => release() }
}

describe('playlists that are turned off', () => {
  it('never run on a schedule or after a download, only when someone asks', async () => {
    const { off, ran, queue } = setup()
    off.add(1)
    await queue.run(1)
    await queue.run(1, { resync: true })
    expect(ran).toEqual([])
    await queue.run(1, { manual: true })
    expect(ran).toEqual([1])
    expect([queue.depth(), queue.holdsDownloads()]).toEqual([0, false])
  })

  it('stay put when turned off while waiting in line', async () => {
    const { off, ran, queue, release } = setup()
    const first = queue.run(99)
    const waiting = queue.run(1, { resync: true })
    await vi.waitFor(() => expect(ran).toEqual([99]))
    off.add(1)
    release()
    await Promise.all([first, waiting])
    expect(ran).toEqual([99])
  })

  it('still run when Generate is tapped while an automatic run waits', async () => {
    const { off, ran, queue, release } = setup()
    off.add(1)
    const first = queue.run(99)
    const auto = queue.run(1, { resync: true })
    expect(queue.isWaiting(1)).toBe(true)
    expect(queue.run(1, { manual: true })).toBe(auto)
    await vi.waitFor(() => expect(ran).toEqual([99]))
    release()
    await Promise.all([first, auto])
    expect(ran).toEqual([99, 1])
  })
})

it('runs one at a time, carries on past a failure, and only some runs hold downloads', async () => {
  const { ran, queue, release } = setup()
  const first = queue.run(99, { resync: true })
  expect(queue.holdsDownloads()).toBe(false)
  const failing = queue.run(13)
  const edit = queue.exclusive(async () => ran.push(-1))
  const last = queue.run(2)
  expect([queue.depth(), queue.holdsDownloads()]).toEqual([3, true])
  await vi.waitFor(() => expect(ran).toEqual([99]))
  release()
  await first
  await expect(failing).rejects.toThrow('Plex is down')
  await Promise.all([edit, last])
  expect(ran).toEqual([99, 13, -1, 2])
  expect([queue.depth(), queue.holdsDownloads()]).toEqual([0, false])
})
