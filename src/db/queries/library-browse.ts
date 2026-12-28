import { sql } from 'drizzle-orm'
import type { Database } from '@/db'

// Read-only browsing of what's in the library (Library page). Artists and
// albums come from the synced library tables (the music folder + this user's Plex),
// de-duplicated across sources; per-file detail (quality) comes from
// library_tracks, which the built-in downloader writes.

function ownedBy(userId: number) {
  return sql`(user_id IS NULL OR user_id = ${userId})`
}

export async function librarySummary(db: Database, userId: number) {
  const res = await db.execute(sql`
    SELECT
      (SELECT count(DISTINCT la.name_normalized)::int
        FROM library_artists la
        JOIN library_albums al ON al.source = la.source AND al.source_artist_id = la.source_artist_id
          AND al.user_id IS NOT DISTINCT FROM la.user_id
        WHERE (la.user_id IS NULL OR la.user_id = ${userId})) AS artists,
      (SELECT count(DISTINCT la.name_normalized || '::' || al.title_normalized)::int
        FROM library_albums al
        JOIN library_artists la ON al.source = la.source AND al.source_artist_id = la.source_artist_id
          AND al.user_id IS NOT DISTINCT FROM la.user_id
        WHERE (al.user_id IS NULL OR al.user_id = ${userId})) AS albums,
      (SELECT count(*)::int FROM library_tracks) AS tracks,
      (SELECT count(*)::int FROM downloads WHERE status = 'imported' AND replaces_path IS NULL AND completed_at > now() - interval '7 days') AS added_this_week
  `)
  const tiers = await db.execute(sql`
    SELECT coalesce(quality_tier, 'unknown') AS tier, count(*)::int AS n
    FROM library_tracks GROUP BY 1 ORDER BY 2 DESC
  `)
  const row = (res.rows[0] ?? {}) as {
    artists: number
    albums: number
    tracks: number
    added_this_week: number
  }
  return {
    artists: row.artists ?? 0,
    albums: row.albums ?? 0,
    tracks: row.tracks ?? 0,
    addedThisWeek: row.added_this_week ?? 0,
    qualityBreakdown: (tiers.rows as Array<{ tier: string; n: number }>).map((t) => ({
      tier: t.tier,
      count: t.n,
    })),
  }
}

export type LibraryArtistCard = {
  key: string
  name: string
  mbid: string | null
  albumCount: number
  imageUrl: string | null
  genres: string[]
}

export async function listLibraryArtists(
  db: Database,
  opts: { userId: number; q?: string; letter?: string; limit: number; offset: number },
): Promise<{ items: LibraryArtistCard[]; total: number }> {
  const filters = [ownedBy(opts.userId)]
  if (opts.q) filters.push(sql`name ILIKE ${`%${opts.q}%`}`)
  if (opts.letter === '#') filters.push(sql`name !~* '^[a-z]'`)
  else if (opts.letter) filters.push(sql`upper(left(name, 1)) = ${opts.letter.toUpperCase()}`)
  const where = sql.join(filters, sql` AND `)
  // Albums attach to artists by (source, source_artist_id) -- album rows
  // rarely carry an artist MBID, so joining on MBID undercounted to zero.
  const res = await db.execute(sql`
    WITH la AS (
      SELECT id, user_id, source, source_artist_id, name, name_normalized, mbid, genres
      FROM library_artists WHERE ${where}
    ),
    a AS (
      -- One entry per artist name: the same artist from Plex and the music
      -- folder may have a MusicBrainz id on one side only.
      SELECT la.name_normalized AS key, min(la.name) AS name,
        (array_agg(la.mbid) FILTER (WHERE la.mbid IS NOT NULL))[1] AS mbid,
        max(array_to_string(la.genres, '|')) AS genres,
        count(DISTINCT al.title_normalized)::int AS album_count
      FROM la
      LEFT JOIN library_albums al ON al.source = la.source AND al.source_artist_id = la.source_artist_id
        AND al.user_id IS NOT DISTINCT FROM la.user_id
      GROUP BY 1
      -- An artist row can exist with no albums left; the Library page
      -- shows only what's actually owned.
      HAVING count(al.id) > 0
    )
    SELECT a.key, a.name, a.mbid, a.genres, a.album_count, count(*) OVER ()::int AS total,
      -- Not a join: the id isn't unique in artists, and a second row would
      -- list the artist twice.
      (SELECT m.image_url FROM artists m
        WHERE m.musicbrainz_id = a.mbid AND m.image_url IS NOT NULL LIMIT 1) AS image_url
    FROM a
    ORDER BY lower(a.name)
    LIMIT ${opts.limit} OFFSET ${opts.offset}
  `)
  const rows = res.rows as Array<{
    key: string
    name: string
    mbid: string | null
    genres: string | null
    image_url: string | null
    album_count: number
    total: number
  }>
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((r) => ({
      key: r.key,
      name: r.name,
      mbid: r.mbid,
      albumCount: r.album_count ?? 0,
      imageUrl: r.image_url,
      genres: r.genres ? r.genres.split('|').filter(Boolean).slice(0, 3) : [],
    })),
  }
}

export type RecentAddition = {
  id: number
  kind: 'album' | 'track'
  title: string
  artistName: string
  coverUrl: string | null
  fileCount: number
  source: string | null
  qualityTier: string | null
  playlistName: string | null
  completedAt: string
}

/**
 * What the downloader recently brought in -- newest first, one card per fetch.
 * The playlist that asked for it is named to that playlist's owner and to
 * admins; other members don't see whose playlist it was.
 */
export async function recentAdditions(
  db: Database,
  viewer: { userId: number; isAdmin: boolean },
  limit: number,
): Promise<RecentAddition[]> {
  const res = await db.execute(sql`
    SELECT d.id, d.kind, coalesce(d.album_title, d.title) AS title, d.title AS track_title, d.artist_name,
      coalesce(d.catalog->'album'->>'coverUrl', d.catalog->>'coverUrl') AS cover_url, coalesce(jsonb_array_length(d.files), 0)::int AS file_count,
      d.source, d.quality_tier, CASE WHEN ${viewer.isAdmin} OR p.user_id = ${viewer.userId} THEN p.name END AS playlist_name, d.completed_at
    FROM downloads d LEFT JOIN playlists p ON p.id = d.playlist_id
    WHERE d.status = 'imported' AND coalesce(jsonb_array_length(d.files), 0) > 0
      AND d.replaces_path IS NULL -- upgrades replace music you had, they aren't new
    ORDER BY d.completed_at DESC
    LIMIT ${limit}
  `)
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    id: r.id as number,
    kind: r.kind as 'album' | 'track',
    title: (r.kind === 'track' ? r.track_title : r.title) as string,
    artistName: r.artist_name as string,
    coverUrl: (r.cover_url as string | null) ?? null,
    fileCount: r.file_count as number,
    source: (r.source as string | null) ?? null,
    qualityTier: (r.quality_tier as string | null) ?? null,
    playlistName: (r.playlist_name as string | null) ?? null,
    completedAt: String(r.completed_at),
  }))
}
