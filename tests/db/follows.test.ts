// @vitest-environment node
/* biome-ignore-all lint/style/noNonNullAssertion: rows just inserted */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import { deleteFollow, followArtist, listFollows, setFollowMode } from '@/db/queries/downloads'
import * as schema from '@/db/schema'
import { makeTestDb } from '../helpers/test-db'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let db: Database
let close: () => Promise<void>

beforeAll(async () => {
  const t = await makeTestDb()
  db = t.db as unknown as Database
  close = t.close
})
afterAll(async () => close())
beforeEach(async () => {
  await db.delete(schema.followedArtists)
})

describe('follows', () => {
  it('an import (off) never overrides a mode chosen by hand', async () => {
    await followArtist(db, { name: 'Blur' }, undefined, { newReleases: 'ask' })
    await followArtist(db, { name: 'Blur' }, undefined, { newReleases: 'off' })
    expect((await listFollows(db))[0]?.newReleases).toBe('ask')
    // ...but choosing again by hand does.
    await followArtist(db, { name: 'Blur' }, undefined, { newReleases: 'auto' })
    expect((await listFollows(db))[0]?.newReleases).toBe('auto')
  })

  it('changes a follow any time, and unfollows', async () => {
    await followArtist(db, { name: 'Pulp' }, undefined, { newReleases: 'off' })
    const [f] = await listFollows(db)
    expect(await setFollowMode(db, f!.id, 'ask')).toBe(true)
    expect((await listFollows(db))[0]?.newReleases).toBe('ask')
    expect(await deleteFollow(db, f!.id)).toBe(true)
    expect(await listFollows(db)).toEqual([])
    expect(await setFollowMode(db, f!.id, 'auto')).toBe(false)
  })
})
