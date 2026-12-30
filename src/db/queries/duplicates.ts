import { dirname } from 'node:path'
import { and, desc, eq, inArray, isNull, like, lte, notInArray, sql } from 'drizzle-orm'
import type { Database } from '@/db'
import {
  downloads,
  duplicateIgnores,
  libraryTracks,
  libraryTrash,
  playlistTracks,
} from '@/db/schema'
import { IN_FLIGHT } from './downloads'

/** Library rows that share an artist and title, or an ISRC, with another one. */
export async function listDuplicateCandidates(db: Database, root: string) {
  return db
    .select()
    .from(libraryTracks)
    .where(
      and(
        like(libraryTracks.path, `${root}/%`),
        isNull(libraryTracks.missingSince),
        sql`(${libraryTracks.matchKey} IN (
              SELECT match_key FROM library_tracks WHERE missing_since IS NULL GROUP BY match_key HAVING count(*) > 1)
          OR ${libraryTracks.isrc} IN (
              SELECT isrc FROM library_tracks WHERE isrc IS NOT NULL AND missing_since IS NULL
              GROUP BY isrc HAVING count(*) BETWEEN 2 AND 12))`,
      ),
    )
}

/** A song's file, then others of the same album in its folder. */
export async function listCoverPaths(db: Database, id: number): Promise<string[]> {
  const [own] = await db
    .select({ path: libraryTracks.path, album: libraryTracks.albumTitle })
    .from(libraryTracks)
    .where(eq(libraryTracks.id, id))
  if (!own) return []
  if (!own.album) return [own.path]
  const folder = dirname(own.path)
  const rows = await db
    .select({ path: libraryTracks.path })
    .from(libraryTracks)
    .where(
      and(
        sql`starts_with(${libraryTracks.path}, ${`${folder}/`})`,
        eq(libraryTracks.albumTitle, own.album),
      ),
    )
    .orderBy(libraryTracks.path)
  const others = rows.map((r) => r.path).filter((p) => p !== own.path && dirname(p) === folder)
  return [own.path, ...others]
}

/** Songs per folder, over the whole library. */
export async function countByFolder(db: Database): Promise<Map<string, number>> {
  const folder = sql<string>`regexp_replace(${libraryTracks.path}, '/[^/]+$', '')`
  const rows = await db
    .select({ folder, n: sql<number>`count(*)::int` })
    .from(libraryTracks)
    .where(isNull(libraryTracks.missingSince))
    .groupBy(sql`1`)
  return new Map(rows.map((r) => [r.folder, r.n]))
}

export async function getTrackByPath(db: Database, path: string) {
  const [row] = await db.select().from(libraryTracks).where(eq(libraryTracks.path, path))
  return row ?? null
}

export const listIgnores = (db: Database) =>
  db.select().from(duplicateIgnores).orderBy(desc(duplicateIgnores.createdAt))

export async function addIgnore(
  db: Database,
  row: { title: string; artistName: string; paths: string[] },
) {
  await db.insert(duplicateIgnores).values(row)
}

export async function removeIgnore(db: Database, id: number): Promise<boolean> {
  const rows = await db
    .delete(duplicateIgnores)
    .where(eq(duplicateIgnores.id, id))
    .returning({ id: duplicateIgnores.id })
  return rows.length > 0
}

/** A better copy of one of these files is being fetched right now. */
export async function hasActiveUpgrade(db: Database, paths: string[]): Promise<boolean> {
  const rows = await db
    .select({ id: downloads.id })
    .from(downloads)
    .where(and(inArray(downloads.replacesPath, paths), inArray(downloads.status, IN_FLIGHT)))
    .limit(1)
  return rows.length > 0
}

/** Stop looking for a better copy of a file that's going: it would come back. */
export async function cancelUpgradesOf(db: Database, path: string): Promise<void> {
  await db
    .update(downloads)
    .set({ status: 'failed', error: 'Cancelled', nextAttemptAt: null, updatedAt: new Date() })
    .where(and(eq(downloads.replacesPath, path), notInArray(downloads.status, ['imported'])))
}

/** DJ Llama's own playlist records follow the change made in Plex. */
export async function repointPlaylistTracks(
  db: Database,
  fromRatingKeys: string[],
  toRatingKey: string,
): Promise<void> {
  if (fromRatingKeys.length === 0) return
  await db
    .update(playlistTracks)
    .set({ ratingKey: toRatingKey })
    .where(inArray(playlistTracks.ratingKey, fromRatingKeys))
}

export type TrashRow = typeof libraryTrash.$inferSelect

export const listTrash = (db: Database) =>
  db.select().from(libraryTrash).orderBy(desc(libraryTrash.trashedAt), desc(libraryTrash.id))

export async function getTrash(db: Database, id: number): Promise<TrashRow | null> {
  const [row] = await db.select().from(libraryTrash).where(eq(libraryTrash.id, id))
  return row ?? null
}

export async function addTrash(
  db: Database,
  row: typeof libraryTrash.$inferInsert,
): Promise<TrashRow> {
  const [created] = await db.insert(libraryTrash).values(row).returning()
  return created as TrashRow
}

export async function setTrashPath(db: Database, id: number, trashPath: string): Promise<void> {
  await db.update(libraryTrash).set({ trashPath }).where(eq(libraryTrash.id, id))
}

export async function deleteTrash(db: Database, id: number): Promise<void> {
  await db.delete(libraryTrash).where(eq(libraryTrash.id, id))
}

export const listExpiredTrash = (db: Database, now: Date) =>
  db.select().from(libraryTrash).where(lte(libraryTrash.purgeAt, now))
