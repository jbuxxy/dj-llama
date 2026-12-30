import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { albumTitleKey } from '@/core/catalog/album-title'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import type { Database } from '@/db'
import { libraryTracks, unmonitoredSongs } from '@/db/schema'
import { type LibraryTrackRow, sameSongs } from './downloads'

// Songs taken out of the library on purpose. Playlist syncs and followed
// artists leave them alone; asking for one takes it off this list.

export type UnmonitoredSong = typeof unmonitoredSongs.$inferSelect
export type WantedSong = {
  isrc?: string | null
  matchKey: string
  durationMs?: number | null
  /** Asked for as part of this album: only its place on that album counts. */
  onAlbum?: string
}

const albumOf = (r: { albumTitle: string | null }) =>
  r.albumTitle ? albumTitleKey(r.albumTitle) : ''

export const listUnmonitored = (db: Database) =>
  db
    .select()
    .from(unmonitoredSongs)
    .orderBy(
      desc(unmonitoredSongs.removedAt),
      unmonitoredSongs.discNumber,
      unmonitoredSongs.trackNumber,
    )

async function find(db: Database, wanted: WantedSong): Promise<UnmonitoredSong[]> {
  const rows = await db
    .select()
    .from(unmonitoredSongs)
    .where(
      or(
        wanted.isrc ? eq(unmonitoredSongs.isrc, wanted.isrc) : undefined,
        eq(unmonitoredSongs.matchKey, wanted.matchKey),
      ),
    )
  return sameSongs(rows, wanted)
}

export const isUnmonitored = async (db: Database, wanted: WantedSong) =>
  (await find(db, wanted)).length > 0

/** Someone asked for it: forget it was deleted. */
export async function monitorAgain(db: Database, wanted: WantedSong): Promise<void> {
  const ids = (await find(db, wanted)).map((r) => r.id)
  if (ids.length > 0) await db.delete(unmonitoredSongs).where(inArray(unmonitoredSongs.id, ids))
}

/** "Download again" on a missing song: the new file takes the lost one's place. */
export async function forgetMissing(db: Database, wanted: WantedSong): Promise<void> {
  const missing = await db
    .select()
    .from(libraryTracks)
    .where(
      and(
        isNotNull(libraryTracks.missingSince),
        or(
          wanted.isrc ? eq(libraryTracks.isrc, wanted.isrc) : undefined,
          eq(libraryTracks.matchKey, wanted.matchKey),
        ),
      ),
    )
  const gone = sameSongs(missing, wanted).map((r) => r.id)
  if (gone.length > 0) await db.delete(libraryTracks).where(inArray(libraryTracks.id, gone))
}

/** The same for an album whose songs aren't known by name. */
export async function monitorAlbumAgain(
  db: Database,
  artistName: string,
  title: string,
): Promise<void> {
  const artist = normalizeArtistName(artistName)
  const ids = (await db.select().from(unmonitoredSongs))
    .filter(
      (r) =>
        albumOf(r) === albumTitleKey(title) &&
        normalizeArtistName(r.albumArtist ?? r.artistName) === artist,
    )
    .map((r) => r.id)
  if (ids.length > 0) await db.delete(unmonitoredSongs).where(inArray(unmonitoredSongs.id, ids))
}

/** Remember songs just taken out, except ones still here in another file of that album. */
export async function keepUnmonitored(
  db: Database,
  rows: LibraryTrackRow[],
  reason: UnmonitoredSong['reason'],
): Promise<void> {
  if (rows.length === 0) return
  const others = await db
    .select({ matchKey: libraryTracks.matchKey, albumTitle: libraryTracks.albumTitle })
    .from(libraryTracks)
    .where(
      and(
        inArray(
          libraryTracks.matchKey,
          rows.map((r) => r.matchKey),
        ),
        isNull(libraryTracks.missingSince),
      ),
    )
  const here = new Set(others.map((r) => `${r.matchKey}::${albumOf(r)}`))
  for (const r of rows) {
    if (here.has(`${r.matchKey}::${albumOf(r)}`)) continue
    const song = {
      path: r.path,
      artistName: r.artistName,
      albumArtist: r.albumArtist,
      albumTitle: r.albumTitle,
      title: r.title,
      matchKey: r.matchKey,
      isrc: r.isrc,
      durationMs: r.durationMs,
      trackNumber: r.trackNumber,
      discNumber: r.discNumber,
      releaseYear: r.releaseYear,
      releaseType: r.releaseType,
      releaseGroupMbid: r.releaseGroupMbid,
      albumArtistMbid: r.albumArtistMbid,
      reason,
      removedAt: new Date(),
    }
    await db
      .insert(unmonitoredSongs)
      .values(song)
      .onConflictDoUpdate({ target: unmonitoredSongs.path, set: song })
  }
}

/** Songs that are back in the library, on the same album, aren't deleted any more. */
export async function monitorOwned(db: Database): Promise<void> {
  const removed = await db.select().from(unmonitoredSongs)
  if (removed.length === 0) return
  const owned = await db
    .select({ matchKey: libraryTracks.matchKey, albumTitle: libraryTracks.albumTitle })
    .from(libraryTracks)
    .where(
      and(
        isNull(libraryTracks.missingSince),
        inArray(libraryTracks.matchKey, [...new Set(removed.map((r) => r.matchKey))]),
      ),
    )
  const here = new Set(owned.map((r) => `${r.matchKey}::${albumOf(r)}`))
  const ids = removed.filter((r) => here.has(`${r.matchKey}::${albumOf(r)}`)).map((r) => r.id)
  if (ids.length > 0) await db.delete(unmonitoredSongs).where(inArray(unmonitoredSongs.id, ids))
}

/** Albums with none of their songs left stop counting as owned, without waiting for the next sync. */
export async function dropEmptyAlbums(
  db: Database,
  rows: Array<Pick<LibraryTrackRow, 'artistName' | 'albumArtist' | 'albumTitle'>>,
): Promise<void> {
  const albums = new Map<string, { artist: string; title: string }>()
  for (const r of rows) {
    if (!r.albumTitle) continue
    const artist = r.albumArtist ?? r.artistName
    albums.set(`${artist}::${r.albumTitle}`.toLowerCase(), { artist, title: r.albumTitle })
  }
  for (const { artist, title } of albums.values()) {
    await db.execute(sql`
      DELETE FROM library_albums al USING library_artists la
      WHERE al.source = la.source AND al.source_artist_id = la.source_artist_id
        AND al.user_id IS NOT DISTINCT FROM la.user_id
        AND la.name_normalized = ${normalizeArtistName(artist)}
        AND al.title_normalized = ${normalizeAlbumTitle(title)}
        AND NOT EXISTS (SELECT 1 FROM library_tracks t
          WHERE lower(t.album_title) = lower(${title})
            AND lower(coalesce(t.album_artist, t.artist_name)) = lower(${artist}))
    `)
  }
}

export const listTracksByIds = (db: Database, ids: number[]) =>
  db.select().from(libraryTracks).where(inArray(libraryTracks.id, ids))

export const listMissing = (db: Database) =>
  db
    .select()
    .from(libraryTracks)
    .where(isNotNull(libraryTracks.missingSince))
    .orderBy(desc(libraryTracks.missingSince), libraryTracks.path)

export const listUnmonitoredByIds = (db: Database, ids: number[]) =>
  db.select().from(unmonitoredSongs).where(inArray(unmonitoredSongs.id, ids))

/** The library's files by an artist, optionally on one album. */
export async function listSongsBy(
  db: Database,
  artist: string,
  album?: string,
): Promise<LibraryTrackRow[]> {
  const credit = sql<string>`coalesce(${libraryTracks.albumArtist}, ${libraryTracks.artistName})`
  const want = normalizeArtistName(artist)
  const names = (await db.selectDistinct({ name: credit }).from(libraryTracks))
    .map((r) => r.name)
    .filter((n) => normalizeArtistName(n) === want)
  if (names.length === 0) return []
  const rows = await db
    .select()
    .from(libraryTracks)
    .where(inArray(credit, names))
    .orderBy(libraryTracks.discNumber, libraryTracks.trackNumber, libraryTracks.title)
  if (!album) return rows
  const key = albumTitleKey(album)
  return rows.filter((r) => r.albumTitle && albumTitleKey(r.albumTitle) === key)
}

/** Missing songs, for looking whether their files are back. */
export const listWaiting = (db: Database) =>
  db
    .select({ path: libraryTracks.path, plexGoneAt: libraryTracks.plexGoneAt })
    .from(libraryTracks)
    .where(isNotNull(libraryTracks.missingSince))
