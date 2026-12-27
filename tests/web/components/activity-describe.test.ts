// @vitest-environment node
import { expect, describe as group, it } from 'vitest'
import { describe } from '@/web/components/requests/activity-section'
import type { ActivityItem } from '@/web/lib/api'

const item = (over: Partial<ActivityItem>): ActivityItem =>
  ({
    id: 1,
    kind: 'track',
    status: 'queued',
    artistName: 'A',
    title: 'T',
    albumTitle: null,
    wantedTrackTitle: null,
    source: null,
    qualityTier: null,
    progress: null,
    attempts: 1,
    error: null,
    files: null,
    playlistId: null,
    nextAttemptAt: null,
    createdAt: '',
    updatedAt: '',
    completedAt: null,
    coverUrl: null,
    playlistName: null,
    childCount: 0,
    triedCount: 0,
    parentId: null,
    isrc: null,
    ...over,
  }) as ActivityItem

group('activity descriptions', () => {
  it('says a pasted link or picked copy is up next', () => {
    const queued = (viaLink?: boolean) =>
      describe(item({ catalog: { manualPick: { source: 'deezer', viaLink } } })).headline
    expect(queued(true)).toBe('Up next from your Deezer link')
    expect(queued()).toBe('Up next: the Deezer copy you picked')
    expect(describe(item({})).headline).toBe('Waiting for a free download slot')
  })

  it('explains imports in plain words', () => {
    expect(
      describe(
        item({ status: 'imported', files: ['a', 'b'], qualityTier: 'high', source: 'soulseek' }),
      ).headline,
    ).toBe('Added 2 songs · High · via Soulseek')
  })

  it('turns raw errors into reasons and keeps the details', () => {
    const d = describe(
      item({ status: 'failed', error: 'Soulseek transfer stalled', attempts: 3, triedCount: 2 }),
    )
    expect(d.headline).toBe('The download stalled')
    expect(d.details.join(' ')).toContain('2 copies were rejected')
    expect(d.details.join(' ')).toContain('Tried 3 times')
  })

  it('mentions songs split off an incomplete album', () => {
    expect(
      describe(item({ kind: 'album', status: 'imported', files: ['a'], childCount: 2 })).details[0],
    ).toContain('2 songs weren’t on the copy found')
  })

  it('calls out a full disk', () => {
    expect(
      describe(item({ status: 'failed', error: 'Paused: less than 2 GB free on /music' })).headline,
    ).toContain('disk is almost full')
  })
})
