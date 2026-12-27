import { and, eq, inArray, like, sql } from 'drizzle-orm'
import type { FetchedAlbum } from '@/core/library/incomplete'
import type { Database } from '@/db'
import { downloads, libraryTracks } from '@/db/schema'
import { ACTIVE } from './downloads'

export const listLibrarySongs = (db: Database, root: string) =>
  db
    .select({
      id: libraryTracks.id,
      path: libraryTracks.path,
      title: libraryTracks.title,
      artistName: libraryTracks.artistName,
      albumArtist: libraryTracks.albumArtist,
      albumTitle: libraryTracks.albumTitle,
      isrc: libraryTracks.isrc,
      trackNumber: libraryTracks.trackNumber,
      discNumber: libraryTracks.discNumber,
      durationMs: libraryTracks.durationMs,
      releaseType: libraryTracks.releaseType,
    })
    .from(libraryTracks)
    .where(like(libraryTracks.path, `${root}/%`))

/** Albums DJ Llama looked up, with their tracklists. */
export async function listFetchedAlbums(db: Database): Promise<FetchedAlbum[]> {
  const rows = await db
    .select({
      downloadId: downloads.id,
      artistName: downloads.artistName,
      title: downloads.title,
      album: sql<FetchedAlbum['album']>`${downloads.catalog}->'album'`,
      tracks: sql<FetchedAlbum['tracks'] | null>`${downloads.catalog}->'albumTracks'`,
    })
    .from(downloads)
    .where(and(eq(downloads.kind, 'album'), sql`${downloads.catalog} ? 'albumTracks'`))
  return rows.map((r) => ({ ...r, tracks: r.tracks ?? [] }))
}

/** Titles of the albums being fetched, and of those whose missing songs are. */
export async function listActiveAlbumTitles(db: Database): Promise<string[]> {
  const rows = await db
    .select({ title: downloads.title, album: downloads.albumTitle })
    .from(downloads)
    .where(inArray(downloads.status, ACTIVE))
  return rows.map((r) => r.album ?? r.title)
}

/** Fetch an album again from the start, all of it, even one that gave up for a single. */
export async function requeueWholeAlbum(db: Database, id: number): Promise<void> {
  await db
    .update(downloads)
    .set({
      status: 'queued',
      attempts: 0,
      error: null,
      nextAttemptAt: null,
      wantedTrackTitle: null,
      catalog: sql`${downloads.catalog} - 'song'`,
      updatedAt: new Date(),
    })
    .where(and(eq(downloads.id, id), inArray(downloads.status, ['not_found', 'failed'])))
}
