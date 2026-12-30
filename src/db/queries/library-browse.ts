import { sql } from 'drizzle-orm'
import { albumTitleKey } from '@/core/catalog/album-title'
import { normalizeArtistName } from '@/core/library/normalize'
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
      (SELECT count(*)::int FROM library_tracks WHERE missing_since IS NULL) AS tracks,
      (SELECT count(*)::int FROM downloads WHERE status = 'imported' AND replaces_path IS NULL AND completed_at > now() - interval '7 days') AS added_this_week
  `)
  const tiers = await db.execute(sql`
    SELECT coalesce(quality_tier, 'unknown') AS tier, count(*)::int AS n
    FROM library_tracks WHERE missing_since IS NULL GROUP BY 1 ORDER BY 2 DESC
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

export type RecentSong = { title: string; artistName: string; completedAt: string }

export type RecentAddition = {
  id: number
  /** 'track' when a single song is all that was added from its album. */
  kind: 'album' | 'track'
  title: string
  artistName: string
  coverUrl: string | null
  /** Newest first; songs that arrived together keep their album order. */
  songs: RecentSong[]
  source: string | null
  qualityTier: string | null
  playlistName: string | null
  /** When the newest song landed: decides the card's place in line. */
  completedAt: string
}

// Newest downloads looked at when building the cards. Far more than one page
// needs, so an album's earlier songs are still found.
const RECENT_WINDOW = 3000

type RecentRow = {
  id: number
  kind: 'album' | 'track'
  title: string
  album_title: string | null
  artist_name: string
  album_artist: string | null
  cover_url: string | null
  source: string | null
  quality_tier: string | null
  playlist_name: string | null
  completed_ms: number
}

/** "03 - Kody.flac" -> "Kody", for files the library no longer has a row for. */
function titleFromPath(path: string): string {
  const name = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '')
  return name.replace(/^(?:\d+-)?\d{1,3}(?:\s*[-.]\s+|\s+)(?=\S)/, '')
}

/**
 * What the downloader recently brought in: one card per album, however many
 * downloads its songs took, placed by the last song in.
 * The playlist that asked for it is named to that playlist's owner and to
 * admins; other members don't see whose playlist it was.
 */
export async function recentAdditions(
  db: Database,
  viewer: { userId: number; isAdmin: boolean },
  limit: number,
): Promise<RecentAddition[]> {
  const res = await db.execute(sql`
    SELECT d.id, d.kind, d.title, d.artist_name,
      CASE WHEN d.kind = 'album' THEN coalesce(d.album_title, d.title) ELSE d.album_title END AS album_title,
      d.catalog->'album'->>'artistName' AS album_artist,
      coalesce(d.catalog->'album'->>'coverUrl', d.catalog->>'coverUrl') AS cover_url,
      d.source, d.quality_tier, CASE WHEN ${viewer.isAdmin} OR p.user_id = ${viewer.userId} THEN p.name END AS playlist_name,
      (extract(epoch FROM d.completed_at) * 1000)::float8 AS completed_ms
    FROM downloads d LEFT JOIN playlists p ON p.id = d.playlist_id
    WHERE d.status = 'imported' AND coalesce(jsonb_array_length(d.files), 0) > 0
      AND d.completed_at IS NOT NULL
      AND d.replaces_path IS NULL -- upgrades replace music you had, they aren't new
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(d.files) AS kept(path)
        WHERE NOT EXISTS (SELECT 1 FROM unmonitored_songs u WHERE u.path = kept.path)) -- all deleted since
    ORDER BY d.completed_at DESC, d.id DESC
    LIMIT ${RECENT_WINDOW}
  `)
  // Rows come newest first, so each album takes the place of its latest song.
  const groups = new Map<string, RecentRow[]>()
  for (const row of res.rows as RecentRow[]) {
    const key = row.album_title
      ? `${normalizeArtistName(row.album_artist ?? row.artist_name)}::${albumTitleKey(row.album_title)}`
      : `download:${row.id}`
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  const shown = [...groups.values()].slice(0, limit)
  if (shown.length === 0) return []

  const ids = shown.flat().map((r) => r.id)
  const files = await db.execute(sql`
    SELECT d.id, f.path, t.title, t.artist_name
    FROM downloads d
    CROSS JOIN LATERAL jsonb_array_elements_text(d.files) WITH ORDINALITY AS f(path, n)
    LEFT JOIN library_tracks t ON t.path = f.path
    WHERE d.id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})
      AND NOT EXISTS (SELECT 1 FROM unmonitored_songs u WHERE u.path = f.path)
    ORDER BY d.id, t.disc_number NULLS LAST, t.track_number NULLS LAST, f.n
  `)
  const filesOf = new Map<number, Array<{ path: string; title: string | null; artist: string }>>()
  for (const f of files.rows as Array<{
    id: number
    path: string
    title: string | null
    artist_name: string | null
  }>) {
    const list = filesOf.get(f.id) ?? []
    list.push({ path: f.path, title: f.title, artist: f.artist_name ?? '' })
    filesOf.set(f.id, list)
  }

  return shown.map((rows) => {
    const newest = rows[0] as RecentRow
    const songs = new Map<string, RecentSong>()
    for (const row of rows) {
      for (const f of filesOf.get(row.id) ?? []) {
        const title = f.title ?? (row.kind === 'track' ? row.title : titleFromPath(f.path))
        const artistName = f.artist || row.artist_name
        const key = `${artistName}::${title}`.toLowerCase()
        // Fetched twice: it's one song, dated by the latest copy.
        if (!songs.has(key)) {
          songs.set(key, {
            title,
            artistName,
            completedAt: new Date(row.completed_ms).toISOString(),
          })
        }
      }
    }
    const album = rows.find((r) => r.kind === 'album')
    const loneSong = !album && songs.size === 1
    return {
      id: newest.id,
      kind: loneSong ? 'track' : 'album',
      title: loneSong ? newest.title : (album?.album_title ?? newest.album_title ?? newest.title),
      artistName: loneSong
        ? newest.artist_name
        : (album?.artist_name ?? newest.album_artist ?? newest.artist_name),
      coverUrl: rows.find((r) => r.cover_url)?.cover_url ?? null,
      songs: [...songs.values()],
      source: newest.source,
      qualityTier: newest.quality_tier,
      playlistName: rows.find((r) => r.playlist_name)?.playlist_name ?? null,
      completedAt: new Date(newest.completed_ms).toISOString(),
    }
  })
}
