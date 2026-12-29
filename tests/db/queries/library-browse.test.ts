import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Database } from '@/db'
import { librarySummary, listLibraryArtists, recentAdditions } from '@/db/queries/library-browse'
import * as schema from '@/db/schema'

// Run against a real schema: these queries are hand-written SQL, so a renamed
// column only shows up when they are executed.
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 })

const QUEEN = '0383dadf-2a4e-4d10-a46a-e9e041da8eb3'
let db: Database
let userId: number

beforeAll(async () => {
  const pg = drizzle(new PGlite(), { schema })
  await migrate(pg, { migrationsFolder: './drizzle' })
  db = pg as unknown as Database
  const [user] = await db
    .insert(schema.users)
    .values({ username: 'browser', passwordHash: 'x' })
    .returning()
  userId = user?.id ?? 0
  const artist = (source: string, id: string, name: string, mbid: string | null) => ({
    userId: source === 'plex' ? userId : null,
    source,
    sourceArtistId: id,
    name,
    nameNormalized: name.toLowerCase(),
    mbid,
  })
  await db
    .insert(schema.libraryArtists)
    .values([
      artist('filesystem', 'f1', 'Queen', null),
      artist('plex', 'p1', 'Queen', QUEEN),
      artist('filesystem', 'f2', 'ABBA', null),
      artist('filesystem', 'f3', 'No Albums Left', null),
    ])
  const album = (source: string, id: string, artistId: string, title: string) => ({
    userId: source === 'plex' ? userId : null,
    source,
    sourceAlbumId: id,
    sourceArtistId: artistId,
    title,
    titleNormalized: title.toLowerCase(),
  })
  await db
    .insert(schema.libraryAlbums)
    .values([
      album('filesystem', 'a1', 'f1', 'Jazz'),
      album('plex', 'a2', 'p1', 'Jazz'),
      album('plex', 'a3', 'p1', 'The Game'),
      album('filesystem', 'a4', 'f2', 'Arrival'),
    ])
  // Two rows can share a MusicBrainz id; one of them has no picture.
  await db.insert(schema.artists).values([
    { artistKey: crypto.randomUUID(), musicbrainzId: QUEEN, name: 'Queen' },
    {
      artistKey: crypto.randomUUID(),
      musicbrainzId: QUEEN,
      name: 'Queen',
      imageUrl: 'https://img/queen.jpg',
    },
  ])
})

describe('library browse queries', () => {
  it('lists each owned artist once, with album count and picture', async () => {
    const { items, total } = await listLibraryArtists(db, { userId, limit: 60, offset: 0 })
    expect(total).toBe(2)
    expect(items.map((i) => [i.name, i.albumCount, i.imageUrl])).toEqual([
      ['ABBA', 1, null],
      ['Queen', 2, 'https://img/queen.jpg'],
    ])
    expect(items[1]?.mbid).toBe(QUEEN)
  })

  it('filters by search text and letter', async () => {
    const names = async (f: { q?: string; letter?: string }) =>
      (await listLibraryArtists(db, { userId, ...f, limit: 60, offset: 0 })).items.map(
        (i) => i.name,
      )
    expect(await names({ q: 'que' })).toEqual(['Queen'])
    expect(await names({ letter: 'a' })).toEqual(['ABBA'])
    expect(await names({ letter: '#' })).toEqual([])
  })

  it('runs the other Library page queries', async () => {
    await expect(librarySummary(db, userId)).resolves.toBeDefined()
    await expect(recentAdditions(db, { userId, isAdmin: true }, 18)).resolves.toEqual([])
  })

  it('shows an album once, placed by its last song in', async () => {
    const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h))
    const row = (
      kind: 'album' | 'track',
      title: string,
      albumTitle: string | null,
      hour: number,
      files: string[],
    ) => ({
      kind,
      status: 'imported',
      artistName: 'Blur',
      title,
      albumTitle,
      files,
      completedAt: at(hour),
      catalog: { album: albumTitle ? { artistName: 'Blur', title: albumTitle } : null },
    })
    await db
      .insert(schema.downloads)
      .values([
        row('album', 'Parklife', 'Parklife', 1, ['/m/02 - Tracy Jacks.flac', '/m/01.flac']),
        row('track', 'Song 2', 'Blur', 2, ['/m/song2.flac']),
        row('track', 'Badhead', 'Parklife (Deluxe Edition)', 3, ['/m/badhead.flac']),
        row('track', 'Loose', null, 0, ['/m/loose.flac']),
        row('track', 'Already Owned', 'Parklife', 4, []),
      ])
    await db.insert(schema.libraryTracks).values({
      path: '/m/01.flac',
      artistName: 'Blur',
      title: 'Girls & Boys',
      matchKey: 'blur::girls & boys',
      trackNumber: 1,
    })
    const viewer = { userId, isAdmin: true }
    const got = await recentAdditions(db, viewer, 18)
    expect(got.map((r) => [r.kind, r.title, r.completedAt])).toEqual([
      ['album', 'Parklife', at(3).toISOString()],
      ['track', 'Song 2', at(2).toISOString()],
      ['track', 'Loose', at(0).toISOString()],
    ])
    expect(got[0]?.songs.map((s) => [s.title, s.completedAt])).toEqual([
      ['Badhead', at(3).toISOString()],
      ['Girls & Boys', at(1).toISOString()],
      ['Tracy Jacks', at(1).toISOString()],
    ])
    // The limit counts albums, not downloads.
    expect(await recentAdditions(db, viewer, 2)).toHaveLength(2)
  })
})
