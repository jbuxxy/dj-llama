import { and, eq, inArray, sql } from 'drizzle-orm'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import type { Database } from '@/db'
import { libraryAlbums, libraryArtists } from '@/db/schema'

/**
 * Which of these catalog albums are already in the library, matched by
 * artist name and album title against every synced source (Plex, the music
 * folder, Lidarr). Returns their ids.
 */
export async function findOwnedAlbumsByName(
  db: Database,
  albums: Array<{ id: string; artistName: string; title: string }>,
): Promise<Set<string>> {
  if (albums.length === 0) return new Set()
  const names = [...new Set(albums.map((a) => normalizeArtistName(a.artistName)))]
  const rows = await db
    .select({ artist: libraryArtists.nameNormalized, title: libraryAlbums.titleNormalized })
    .from(libraryAlbums)
    .innerJoin(
      libraryArtists,
      and(
        eq(libraryArtists.source, libraryAlbums.source),
        eq(libraryArtists.sourceArtistId, libraryAlbums.sourceArtistId),
        sql`${libraryArtists.userId} IS NOT DISTINCT FROM ${libraryAlbums.userId}`,
      ),
    )
    .where(inArray(libraryArtists.nameNormalized, names))
  const have = new Set(rows.map((r) => `${r.artist}::${r.title}`))
  return new Set(
    albums
      .filter((a) =>
        have.has(`${normalizeArtistName(a.artistName)}::${normalizeAlbumTitle(a.title)}`),
      )
      .map((a) => a.id),
  )
}
