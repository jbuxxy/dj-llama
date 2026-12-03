// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import {
  createUser,
  deleteUser,
  getOwnerUserId,
  getUserById,
  getUserByPlexAccountId,
  getUserByUsername,
  getUserConnections,
  getUserCount,
  listPlexLinkedUsers,
  listUsers,
  markUserAsOwner,
  updateTasteProfileCache,
  updateUser,
  updateUserConnections,
  updateUserPreferences,
} from '@/db/queries/users'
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
  await db.delete(schema.users)
})

describe('users', () => {
  it('creates users without exposing the password hash', async () => {
    const u = await createUser(db, { username: 'ann', passwordHash: 'secret' })
    expect(u).not.toHaveProperty('passwordHash')
    expect(u).toMatchObject({ username: 'ann', isAdmin: false, authProvider: 'local' })
    expect((await getUserByUsername(db, 'ann'))?.passwordHash).toBe('secret')
    expect(await getUserByUsername(db, 'nobody')).toBeNull()
    expect((await getUserById(db, u.id))?.username).toBe('ann')
    expect(await getUserById(db, u.id + 1000)).toBeNull()
    expect(await getUserCount(db)).toBe(1)
  })

  it('picks the owner, else the first admin, else the first user', async () => {
    expect(await getOwnerUserId(db)).toBeNull()
    const first = await createUser(db, { username: 'a', passwordHash: 'x' })
    expect(await getOwnerUserId(db)).toBe(first.id)
    const admin = await createUser(db, { username: 'b', passwordHash: 'x', isAdmin: true })
    expect(await getOwnerUserId(db)).toBe(admin.id)
    const owner = await createUser(db, { username: 'c', passwordHash: 'x' })
    await markUserAsOwner(db, owner.id)
    expect(await getOwnerUserId(db)).toBe(owner.id)
  })

  it('updates fields, preferences and the taste cache', async () => {
    const u = await createUser(db, { username: 'dan', passwordHash: 'x' })
    await updateUser(db, u.id, {
      isAdmin: true,
      email: 'd@example.test',
      autoApproveRequests: true,
    })
    await updateUserPreferences(db, u.id, { theme: 'dark' } as never)
    await updateTasteProfileCache(db, u.id, { topArtists: [] } as never)
    const row = await getUserById(db, u.id)
    expect(row).toMatchObject({ isAdmin: true, email: 'd@example.test', autoApproveRequests: true })
    expect(row?.preferences).toMatchObject({ theme: 'dark' })
    expect(row?.tasteProfileCachedAt).toBeInstanceOf(Date)
  })

  it('lists newest first, hides revoked users, and pages by cursor', async () => {
    const a = await createUser(db, { username: 'a', passwordHash: 'x' })
    const b = await createUser(db, { username: 'b', passwordHash: 'x' })
    const c = await createUser(db, { username: 'c', passwordHash: 'x' })
    await updateUser(db, c.id, { plexAccessRevokedAt: new Date() })

    expect((await listUsers(db)).map((u) => u.id)).toEqual([b.id, a.id])
    expect((await listUsers(db, { includeRevoked: true })).map((u) => u.id)).toEqual([
      c.id,
      b.id,
      a.id,
    ])
    const page1 = await listUsers(db, { limit: 1 })
    expect(page1.map((u) => u.id)).toEqual([b.id])
    const last = page1[0]
    const page2 = await listUsers(db, {
      // biome-ignore lint/style/noNonNullAssertion: just listed
      cursor: { ts: last!.createdAt.toISOString(), id: last!.id },
    })
    expect(page2.map((u) => u.id)).toEqual([a.id])
  })

  it('finds Plex-linked accounts and deletes users', async () => {
    const p = await createUser(db, {
      username: 'plexy',
      passwordHash: 'x',
      authProvider: 'plex',
      plexAccountId: 42,
    })
    await createUser(db, { username: 'local', passwordHash: 'x' })
    expect((await listPlexLinkedUsers(db)).map((u) => u.id)).toEqual([p.id])
    expect((await getUserByPlexAccountId(db, 42))?.id).toBe(p.id)
    expect(await getUserByPlexAccountId(db, 7)).toBeNull()
    await deleteUser(db, p.id)
    expect(await getUserCount(db)).toBe(1)
  })

  it('stores Plex connection details and reads them back', async () => {
    const u = await createUser(db, { username: 'eve', passwordHash: 'x' })
    await updateUserConnections(db, u.id, {
      plexUrl: 'http://plex.local:32400',
      plexToken: 'tok',
      plexSectionId: '3',
    })
    expect(await getUserConnections(db, u.id)).toMatchObject({
      username: 'eve',
      plexUrl: 'http://plex.local:32400',
      plexToken: 'tok',
      plexSectionId: '3',
    })
    expect(await getUserConnections(db, u.id + 1000)).toBeNull()
  })
})
