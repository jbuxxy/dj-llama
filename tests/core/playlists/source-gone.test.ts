import { describe, expect, it, vi } from 'vitest'
import { SpotifyNotFoundError } from '@/core/clients/spotify'
import { fetchWatched, nextSourceTry, SOURCE_GONE_MESSAGE } from '@/core/playlists/source-gone'

const now = new Date('2026-12-30T12:00:00Z')
const fine = { sourceGoneAt: null, sourceRetryAt: null }
const hours = (n: number) => new Date(now.getTime() + n * 3_600_000)
const gone = async () => {
  throw new SpotifyNotFoundError('Spotify embed page reports the entity is unavailable.')
}

describe('fetchWatched', () => {
  it('passes a found playlist straight through', async () => {
    const save = vi.fn()
    expect(await fetchWatched(fine, async () => 'songs', save, now)).toBe('songs')
    expect(save).not.toHaveBeenCalled()
  })

  it('notes a lost one, says so plainly, and keeps the first date', async () => {
    const save = vi.fn()
    await expect(fetchWatched(fine, gone, save, now)).rejects.toThrow(SOURCE_GONE_MESSAGE)
    expect(save).toHaveBeenLastCalledWith({ sourceGoneAt: now, sourceRetryAt: hours(23) })
    const before = { sourceGoneAt: hours(-24 * 5), sourceRetryAt: hours(-1) }
    await expect(fetchWatched(before, gone, save, now)).rejects.toThrow(SOURCE_GONE_MESSAGE)
    expect(save).toHaveBeenLastCalledWith({
      sourceGoneAt: before.sourceGoneAt,
      sourceRetryAt: hours(24 * 7 - 1),
    })
  })

  it('clears the note once it is back', async () => {
    const save = vi.fn()
    await fetchWatched({ sourceGoneAt: hours(-50), sourceRetryAt: hours(9) }, async () => 1, save)
    expect(save).toHaveBeenCalledWith(fine)
  })

  it('leaves other failures as they are, tried again as usual', async () => {
    const save = vi.fn()
    const down = async () => {
      throw new Error('Request failed')
    }
    await expect(fetchWatched(fine, down, save, now)).rejects.toThrow('Request failed')
    expect(save).not.toHaveBeenCalled()
  })
})

it('tries daily for three days, then weekly', () => {
  expect(nextSourceTry(hours(-71), now)).toEqual(hours(23))
  expect(nextSourceTry(hours(-73), now)).toEqual(hours(24 * 7 - 1))
})
