import { sql } from 'drizzle-orm'
import { normalize } from '@/core/targets/playlist-match'
import type { Database } from '@/db'
import type { LibraryScanner } from '../scan'
import type { LibraryAlbum, LibraryArtist, LibrarySource } from './types'

// The music folder as a library source, replacing Lidarr's list of what's
// owned once the built-in downloader runs things. Each sync first brings
// library_tracks up to date with the files (scan.ts: only changed files are
// read), then groups tracks into artists (by album artist) and albums.
// Tags carry MusicBrainz ids (Lidarr/Picard/DJ Llama wrote them), so this
// anchors reconciliation the way Lidarr did.

const TYPE_MAP: Record<string, LibraryAlbum['primaryType']> = {
  album: 'Album',
  ep: 'EP',
  single: 'Single',
  compilation: 'Compilation',
  live: 'Live',
}

type AlbumRow = {
  artist_key: string
  album_key: string
  title: string
  rg: string | null
  artist_mbid: string | null
  year: number | null
  type: string | null
  tracks: number
}

export function createFilesystemLibrarySource(deps: {
  db: Database
  scanner: LibraryScanner
  musicRoot: string
}): LibrarySource {
  const root = deps.musicRoot.replace(/\/+$/, '')
  let albumsByArtist = new Map<string, LibraryAlbum[]>()

  return {
    id: 'filesystem',
    name: 'Music Folder',
    capabilities: ['listArtists', 'listAlbums'],
    userId: null,
    mbidQuality: 'high',

    async listArtists(): Promise<LibraryArtist[]> {
      await deps.scanner.scan(root)
      const like = `${root}/%`
      // mode() = the most common spelling/id among an artist's or album's files.
      const artists = await deps.db.execute<{
        artist_key: string
        name: string
        mbid: string | null
      }>(sql`
        SELECT lower(coalesce(album_artist, artist_name)) AS artist_key,
          mode() WITHIN GROUP (ORDER BY coalesce(album_artist, artist_name)) AS name,
          mode() WITHIN GROUP (ORDER BY coalesce(album_artist_mbid,
            CASE WHEN album_artist IS NULL OR album_artist = artist_name THEN artist_mbid END))
            AS mbid
        FROM library_tracks
        WHERE path LIKE ${like}
        GROUP BY 1
      `)
      // Top genres per artist from the files' genre tags.
      const genreRows = await deps.db.execute<{ artist_key: string; genres: string[] }>(sql`
        SELECT artist_key, array_agg(g ORDER BY n DESC) AS genres FROM (
          SELECT lower(coalesce(album_artist, artist_name)) AS artist_key, trim(x) AS g,
            count(*) AS n,
            row_number() OVER (PARTITION BY lower(coalesce(album_artist, artist_name))
              ORDER BY count(*) DESC) AS rn
          FROM library_tracks, unnest(string_to_array(genre, ';')) x
          WHERE path LIKE ${like} AND trim(x) <> ''
          GROUP BY 1, 2
        ) ranked WHERE rn <= 5 GROUP BY 1
      `)
      const genres = new Map(genreRows.rows.map((r) => [r.artist_key, r.genres]))
      const albums = await deps.db.execute<AlbumRow>(sql`
        SELECT lower(coalesce(album_artist, artist_name)) AS artist_key,
          lower(coalesce(album_title, '')) AS album_key,
          mode() WITHIN GROUP (ORDER BY album_title) AS title,
          mode() WITHIN GROUP (ORDER BY release_group_mbid) AS rg,
          mode() WITHIN GROUP (ORDER BY coalesce(album_artist_mbid, artist_mbid)) AS artist_mbid,
          min(release_year) AS year,
          mode() WITHIN GROUP (ORDER BY release_type) AS type,
          count(*)::int AS tracks
        FROM library_tracks
        WHERE path LIKE ${like} AND coalesce(album_title, '') <> ''
        GROUP BY 1, 2
      `)
      const next = new Map<string, LibraryAlbum[]>()
      for (const a of albums.rows) {
        const list = next.get(a.artist_key) ?? []
        list.push({
          sourceAlbumId: `${a.artist_key}::${a.album_key}`,
          sourceArtistId: a.artist_key,
          title: a.title,
          mbid: a.rg ?? undefined,
          releaseYear: a.year ?? undefined,
          primaryType:
            (a.type ? TYPE_MAP[a.type] : undefined) ?? (a.tracks <= 2 ? 'Single' : 'Album'),
        })
        next.set(a.artist_key, list)
      }
      albumsByArtist = next
      return artists.rows
        .filter((a) => normalize(a.name) !== '')
        .map((a) => ({
          sourceArtistId: a.artist_key,
          name: a.name,
          mbid: a.mbid ?? undefined,
          genres: genres.get(a.artist_key) ?? [],
          knownAlbumTitles: (next.get(a.artist_key) ?? []).map((x) => x.title),
        }))
    },

    async listAlbums(sourceArtistId) {
      return albumsByArtist.get(sourceArtistId) ?? []
    },

    async testConnection() {
      const res = await deps.db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM library_tracks WHERE path LIKE ${`${root}/%`}`,
      )
      const n = res.rows[0]?.n ?? 0
      return { success: true, message: `${n.toLocaleString()} files indexed in ${root}` }
    },
  }
}
