import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { albumTitleKey } from '@/core/catalog/album-title'
import type { Database } from '@/db'
import { downloads, followedArtists, libraryTracks, type NewReleaseMode } from '@/db/schema'

export type DownloadRow = typeof downloads.$inferSelect
export type DownloadStatus =
  | 'queued'
  | 'searching'
  | 'downloading'
  | 'importing'
  | 'imported'
  | 'not_found'
  | 'failed'

/** Statuses a worker is actively processing -- reset to queued on boot. */
export const IN_FLIGHT: DownloadStatus[] = ['searching', 'downloading', 'importing']
/** Statuses that still represent pending work (used for de-duplication). */
export const ACTIVE: DownloadStatus[] = ['queued', ...IN_FLIGHT]

export type EnqueueInput = {
  kind: 'album' | 'track'
  artistName: string
  title: string
  albumTitle?: string | null
  wantedTrackTitle?: string | null
  isrc?: string | null
  upc?: string | null
  durationMs?: number | null
  releaseDate?: string | null
  catalog?: Record<string, unknown> | null
  requestId?: number | null
  playlistId?: number | null
  parentId?: number | null
  requestedByUserId?: number | null
  replacesPath?: string | null
}

/**
 * Adds a fetch unless the same album (UPC) or song (ISRC) is already queued
 * or in flight -- then returns that row instead, so two playlists missing the
 * same song produce one download.
 */
export async function enqueueDownload(
  db: Database,
  input: EnqueueInput,
): Promise<{ row: DownloadRow; created: boolean }> {
  const releaseGroupId = (input.catalog?.musicbrainz as { releaseGroupId?: string } | undefined)
    ?.releaseGroupId
  const album = input.catalog?.album as { id?: string; provider?: string } | undefined
  // Albums from YouTube Music or Deezer often carry no UPC: without a fallback
  // key every playlist re-sync queued the same album again.
  const key =
    input.kind === 'album' && input.upc
      ? eq(downloads.upc, input.upc)
      : input.kind === 'album' && releaseGroupId
        ? sql`${downloads.catalog}->'musicbrainz'->>'releaseGroupId' = ${releaseGroupId}`
        : input.kind === 'album' && album?.id
          ? sql`${downloads.catalog}->'album'->>'id' = ${album.id}`
          : input.kind === 'album'
            ? and(
                sql`lower(${downloads.artistName}) = lower(${input.artistName})`,
                sql`lower(${downloads.title}) = lower(${input.title})`,
              )
            : input.isrc
              ? eq(downloads.isrc, input.isrc)
              : // A song with no ISRC: the same artist and title (playlist
                // re-syncs queued their missing songs again on every run).
                // An upgrade only matches an upgrade of the same file.
                and(
                  sql`lower(${downloads.artistName}) = lower(${input.artistName})`,
                  sql`lower(${downloads.title}) = lower(${input.title})`,
                  input.replacesPath
                    ? eq(downloads.replacesPath, input.replacesPath)
                    : sql`${downloads.replacesPath} is null`,
                )
  if (key) {
    const [existing] = await db
      .select()
      .from(downloads)
      .where(
        and(
          eq(downloads.kind, input.kind),
          key,
          // A download waiting for its retry is still pending work: playlist
          // re-syncs otherwise queued a fresh copy of every song not found yet.
          or(
            inArray(downloads.status, ACTIVE),
            and(
              inArray(downloads.status, ['not_found', 'failed']),
              isNotNull(downloads.nextAttemptAt),
            ),
            // An original album that handed its song to the single: the
            // single is the pending work now. Without this every playlist
            // re-sync queued (and searched) the same album again.
            and(eq(downloads.status, 'not_found'), sql`${downloads.catalog} ? 'song'`),
          ),
        ),
      )
      .limit(1)
    if (existing) {
      // Someone asking for it again (a request, not a re-sync) brings the
      // retry forward.
      if (input.requestId && (existing.status === 'not_found' || existing.status === 'failed')) {
        await db
          .update(downloads)
          .set({ nextAttemptAt: new Date(), updatedAt: new Date() })
          .where(eq(downloads.id, existing.id))
      }
      return { row: existing, created: false }
    }
  }
  const [row] = await db.insert(downloads).values(input).returning()
  if (!row) throw new Error('enqueueDownload: no row returned')
  return { row, created: true }
}

/**
 * What a person chose by hand (a pasted link, a manual search result) goes first.
 * Atomically claims the next runnable download (queued, or a not_found/failed
 * one whose retry time has come) and marks it searching. SKIP LOCKED keeps
 * concurrent workers from ever claiming the same row.
 */
export async function claimNextDownload(db: Database): Promise<DownloadRow | null> {
  const result = await db.execute<{ id: number }>(sql`
    UPDATE downloads SET status = 'searching', attempts = attempts + 1, updated_at = now()
    WHERE id = (
      SELECT id FROM downloads
      WHERE status = 'queued'
         OR (status IN ('not_found', 'failed')
             AND next_attempt_at IS NOT NULL AND next_attempt_at <= now())
      ORDER BY (status = 'queued') DESC, coalesce(catalog ? 'manualPick', false) DESC, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id
  `)
  const id = (result as unknown as { rows?: Array<{ id: number }> }).rows?.[0]?.id
  if (id == null) return null
  const [row] = await db.select().from(downloads).where(eq(downloads.id, id))
  return row ?? null
}

export async function updateDownload(
  db: Database,
  id: number,
  patch: Partial<Omit<typeof downloads.$inferInsert, 'id' | 'createdAt'>>,
): Promise<void> {
  await db
    .update(downloads)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(downloads.id, id))
}

/** On boot: anything a previous process was mid-way through goes back in the queue. */
export async function requeueInFlightDownloads(db: Database): Promise<number> {
  const rows = await db
    .update(downloads)
    .set({ status: 'queued', updatedAt: new Date() })
    .where(inArray(downloads.status, IN_FLIGHT))
    .returning({ id: downloads.id })
  return rows.length
}

export async function listDownloads(
  db: Database,
  opts: { statuses?: DownloadStatus[]; limit?: number } = {},
): Promise<DownloadRow[]> {
  return db
    .select()
    .from(downloads)
    .where(opts.statuses ? inArray(downloads.status, opts.statuses) : undefined)
    .orderBy(desc(downloads.updatedAt))
    .limit(opts.limit ?? 100)
}

export async function getDownload(db: Database, id: number): Promise<DownloadRow | null> {
  const [row] = await db.select().from(downloads).where(eq(downloads.id, id))
  return row ?? null
}

// ---------------------------------------------------------------------------
// library_tracks
// ---------------------------------------------------------------------------

export type LibraryTrackRow = typeof libraryTracks.$inferSelect

export async function upsertLibraryTrack(
  db: Database,
  input: typeof libraryTracks.$inferInsert,
): Promise<void> {
  // Written because the file is there.
  const row = { ...input, missingSince: null }
  await db
    .insert(libraryTracks)
    .values(row)
    .onConflictDoUpdate({ target: libraryTracks.path, set: row })
}

const DUPLICATE_DURATION_TOLERANCE_MS = 3_000

/**
 * A file already in the library for this song: same ISRC, or same
 * normalized artist::title (matchKey) within 3 s of the wanted length. A
 * matchKey hit with no duration on either side still counts -- better to
 * skip a fetch than to create a duplicate copy.
 */
export async function findOwnedTrack(
  db: Database,
  wanted: {
    isrc?: string | null
    matchKey: string
    durationMs?: number | null
    /** Only a copy on this album counts (not a single or another album). */
    onAlbum?: string
    /** A song whose file is missing doesn't count: someone asked for it. */
    presentOnly?: boolean
  },
): Promise<LibraryTrackRow | null> {
  const found = await db
    .select()
    .from(libraryTracks)
    .where(
      and(
        or(
          wanted.isrc ? eq(libraryTracks.isrc, wanted.isrc) : undefined,
          eq(libraryTracks.matchKey, wanted.matchKey),
        ),
        wanted.presentOnly ? isNull(libraryTracks.missingSince) : undefined,
      ),
    )
    // A copy that's here says more than one that's missing.
    .orderBy(sql`${libraryTracks.missingSince} NULLS FIRST`)
    .limit(wanted.onAlbum ? 200 : 20)
  return sameSongs(found, wanted)[0] ?? null
}

/** The rows that are this song, best match (its ISRC) first. */
export function sameSongs<
  T extends {
    isrc: string | null
    matchKey: string
    durationMs: number | null
    albumTitle: string | null
  },
>(
  found: T[],
  wanted: {
    isrc?: string | null
    matchKey: string
    durationMs?: number | null
    onAlbum?: string
  },
): T[] {
  const album = wanted.onAlbum ? albumTitleKey(wanted.onAlbum) : null
  const rows = album
    ? found.filter((r) => r.albumTitle && albumTitleKey(r.albumTitle) === album)
    : found
  const byIsrc = (r: T) => !!wanted.isrc && r.isrc === wanted.isrc
  const byName = (r: T) =>
    r.matchKey === wanted.matchKey &&
    (wanted.durationMs == null ||
      r.durationMs == null ||
      Math.abs(r.durationMs - wanted.durationMs) <= DUPLICATE_DURATION_TOLERANCE_MS)
  return [...rows.filter(byIsrc), ...rows.filter((r) => !byIsrc(r) && byName(r))]
}

/** Whether the library has songs of this album under this album artist. */
export async function hasAlbumFiledUnder(
  db: Database,
  albumArtist: string,
  albumTitle: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: libraryTracks.id })
    .from(libraryTracks)
    .where(
      and(
        sql`lower(${libraryTracks.albumArtist}) = lower(${albumArtist})`,
        sql`lower(${libraryTracks.albumTitle}) = lower(${albumTitle})`,
      ),
    )
    .limit(1)
  return rows.length > 0
}

export async function deleteLibraryTrack(db: Database, path: string): Promise<void> {
  await db.delete(libraryTracks).where(eq(libraryTracks.path, path))
}

export async function countLibraryTracks(db: Database): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(libraryTracks)
    .where(isNotNull(libraryTracks.path))
  return row?.n ?? 0
}

// ---------------------------------------------------------------------------
// Activity (Requests page): downloads grouped by what they need from a person
// ---------------------------------------------------------------------------

export type ActivityBucket = 'progress' | 'attention' | 'waiting' | 'done'

// "Needs attention" = something is broken that a person can fix: a download
// that keeps failing, a source that didn't respond, or the low-disk pause.
// A song no source has yet ('not_found') is "waiting" however often it's been
// tried -- it's rechecked weekly on its own, and its row still offers manual
// search / paste a link. Cancelled rows count as done.
const ATTENTION_SQL = sql`(
  d.status = 'failed' AND coalesce(d.error, '') <> 'Cancelled'
  AND (d.attempts >= 4 OR coalesce(d.error, '') LIKE 'Paused:%' OR coalesce(d.error, '') LIKE 'Search failed:%')
)`
const BUCKET_SQL: Record<ActivityBucket, ReturnType<typeof sql>> = {
  progress: sql`d.status IN ('queued', 'searching', 'downloading', 'importing')`,
  attention: ATTENTION_SQL,
  waiting: sql`(d.status IN ('failed', 'not_found') AND coalesce(d.error, '') <> 'Cancelled' AND NOT ${ATTENTION_SQL})`,
  done: sql`(d.status = 'imported' OR coalesce(d.error, '') = 'Cancelled')`,
}

function visibleTo(userId: number | null) {
  // null = admin: everything. Otherwise downloads for this user's playlists
  // or requests.
  return userId == null
    ? sql`true`
    : sql`(p.user_id = ${userId} OR r.requested_by_user_id = ${userId} OR d.requested_by_user_id = ${userId})`
}

export type ActivityRow = DownloadRow & {
  coverUrl: string | null
  playlistName: string | null
  childCount: number
  triedCount: number
}

// The queue reads top to bottom: what's running, then what's next in the order
// claimNextDownload takes it. Sorting by update time would reshuffle the rows
// on every progress tick. The other buckets are newest first.
const QUEUE_ORDER_SQL = sql`
  CASE d.status WHEN 'importing' THEN 0 WHEN 'downloading' THEN 1 WHEN 'searching' THEN 2 ELSE 3 END,
  (d.status = 'queued' AND coalesce(d.catalog ? 'manualPick', false)) DESC, d.created_at, d.id`

export async function listActivity(
  db: Database,
  opts: { bucket: ActivityBucket; userId: number | null; limit: number; offset: number },
): Promise<ActivityRow[]> {
  const res = await db.execute(sql`
    SELECT d.*, coalesce(d.catalog->'album'->>'coverUrl', d.catalog->>'coverUrl') AS cover_url, p.name AS playlist_name,
      (SELECT count(*)::int FROM downloads c WHERE c.parent_id = d.id) AS child_count,
      coalesce(jsonb_array_length(d.blocklist), 0) AS tried_count
    FROM downloads d
    LEFT JOIN playlists p ON p.id = d.playlist_id
    LEFT JOIN requests r ON r.id = d.request_id
    WHERE ${BUCKET_SQL[opts.bucket]} AND ${visibleTo(opts.userId)} AND d.replaces_path IS NULL
    ORDER BY ${opts.bucket === 'progress' ? QUEUE_ORDER_SQL : sql`d.updated_at DESC`}
    LIMIT ${opts.limit} OFFSET ${opts.offset}
  `)
  return (res.rows as Array<Record<string, unknown>>).map(toActivityRow)
}

export async function activityCounts(
  db: Database,
  userId: number | null,
): Promise<Record<ActivityBucket, number>> {
  const res = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE ${BUCKET_SQL.progress})::int AS progress,
      count(*) FILTER (WHERE ${BUCKET_SQL.attention})::int AS attention,
      count(*) FILTER (WHERE ${BUCKET_SQL.waiting})::int AS waiting,
      count(*) FILTER (WHERE ${BUCKET_SQL.done})::int AS done
    FROM downloads d
    LEFT JOIN playlists p ON p.id = d.playlist_id
    LEFT JOIN requests r ON r.id = d.request_id
    -- Quality upgrades are housekeeping, listed under Settings > Downloader.
    WHERE ${visibleTo(userId)} AND d.replaces_path IS NULL
  `)
  const row = (res.rows[0] ?? {}) as Record<ActivityBucket, number>
  return {
    progress: row.progress ?? 0,
    attention: row.attention ?? 0,
    waiting: row.waiting ?? 0,
    done: row.done ?? 0,
  }
}

/** True when this user may act on (retry/cancel) a download. */
export async function canUserSeeDownload(
  db: Database,
  id: number,
  userId: number,
): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM downloads d
    LEFT JOIN playlists p ON p.id = d.playlist_id
    LEFT JOIN requests r ON r.id = d.request_id
    WHERE d.id = ${id} AND ${visibleTo(userId)} LIMIT 1
  `)
  return res.rows.length > 0
}

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
function toActivityRow(raw: Record<string, unknown>): ActivityRow {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) out[camel(k)] = v
  return out as ActivityRow
}

/** Stop retrying a download (the Cancel button). */
export async function cancelDownload(db: Database, id: number): Promise<void> {
  await db
    .update(downloads)
    .set({ status: 'failed', error: 'Cancelled', nextAttemptAt: null, updatedAt: new Date() })
    .where(eq(downloads.id, id))
}

/**
 * True when an open request other than `requestId` still needs this download:
 * the one that queued it, or one that found it already queued and points at it.
 */
const wantedElsewhere = (requestId: number | undefined) => sql`EXISTS (
  SELECT 1 FROM requests r
  WHERE r.id <> ${requestId ?? -1}
    AND r.dismissed_at IS NULL AND r.library_confirmed_at IS NULL
    AND r.status IN ('pending', 'dispatched')
    AND (r.id = ${downloads.requestId}
      OR r.target_actions->'downloader-builtin'->>'externalId' = ${downloads.id}::text)
)`

/** A request was cancelled: stop its download unless someone else's open request still wants it. */
export async function cancelDownloadForRequest(
  db: Database,
  id: number,
  requestId?: number,
): Promise<boolean> {
  const rows = await db
    .update(downloads)
    .set({ status: 'failed', error: 'Cancelled', nextAttemptAt: null, updatedAt: new Date() })
    .where(and(eq(downloads.id, id), sql`NOT ${wantedElsewhere(requestId)}`))
    .returning({ id: downloads.id })
  return rows.length > 0
}

/**
 * An artist request was cancelled: stop the album downloads it queued
 * (`requestId`; older rows without one match by artist), leaving any that
 * another open request still wants.
 */
export async function cancelArtistDownloads(
  db: Database,
  artist: { mbid?: string; name: string; requestId?: number },
): Promise<number> {
  const who = artist.requestId
    ? eq(downloads.requestId, artist.requestId)
    : artist.mbid
      ? sql`(${downloads.catalog}->'musicbrainz'->>'artistId' = ${artist.mbid} OR lower(${downloads.artistName}) = lower(${artist.name}))`
      : sql`lower(${downloads.artistName}) = lower(${artist.name})`
  const rows = await db
    .update(downloads)
    .set({ status: 'failed', error: 'Cancelled', nextAttemptAt: null, updatedAt: new Date() })
    .where(
      and(
        who,
        eq(downloads.kind, 'album'),
        inArray(downloads.status, [...ACTIVE, 'not_found', 'failed']),
        sql`coalesce(${downloads.error}, '') <> 'Cancelled'`,
        sql`NOT ${wantedElsewhere(artist.requestId)}`,
      ),
    )
    .returning({ id: downloads.id })
  return rows.length
}

/** Another open whole-artist request for the same artist (keeps the follow and its downloads). */
export async function otherArtistRequestOpen(
  db: Database,
  name: string,
  requestId?: number,
): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM requests
    WHERE kind = 'artist' AND id <> ${requestId ?? -1}
      AND lower(artist_name) = lower(${name})
      AND dismissed_at IS NULL AND status IN ('pending', 'dispatched')
    LIMIT 1
  `)
  return res.rows.length > 0
}

// ---------------------------------------------------------------------------
// followed_artists ("new releases only" approvals)
// ---------------------------------------------------------------------------

/** The key a follow is stored under: MusicBrainz id, else catalog id, else the name. */
export const followKey = (artist: { mbid?: string; catalogId?: string; name: string }) =>
  artist.mbid || artist.catalogId || `name:${artist.name.toLowerCase()}`

/**
 * Follow an artist for new releases (see NewReleaseMode). Following an
 * artist already followed sets the chosen mode.
 */
export async function followArtist(
  db: Database,
  artist: { mbid?: string; catalogId?: string; name: string },
  userId?: number,
  opts: { newReleases: NewReleaseMode } = { newReleases: 'auto' },
): Promise<void> {
  await db
    .insert(followedArtists)
    .values({
      artistMbid: artist.mbid || null,
      artistKey: followKey(artist),
      artistName: artist.name,
      userId,
      newReleases: opts.newReleases,
    })
    .onConflictDoUpdate({
      target: followedArtists.artistKey,
      set: { newReleases: opts.newReleases },
    })
}

/** Every follow, by name, for Settings. */
export async function listFollows(db: Database) {
  return db
    .select({
      id: followedArtists.id,
      artistName: followedArtists.artistName,
      newReleases: followedArtists.newReleases,
      followedAt: followedArtists.followedAt,
      lastCheckedAt: followedArtists.lastCheckedAt,
    })
    .from(followedArtists)
    .orderBy(sql`lower(${followedArtists.artistName})`)
}

export async function setFollowMode(
  db: Database,
  id: number,
  newReleases: NewReleaseMode,
): Promise<boolean> {
  const rows = await db
    .update(followedArtists)
    .set({ newReleases })
    .where(eq(followedArtists.id, id))
    .returning({ id: followedArtists.id })
  return rows.length > 0
}

export async function deleteFollow(db: Database, id: number): Promise<boolean> {
  const rows = await db
    .delete(followedArtists)
    .where(eq(followedArtists.id, id))
    .returning({ id: followedArtists.id })
  return rows.length > 0
}

export async function unfollowArtist(db: Database, key: string): Promise<void> {
  await db.delete(followedArtists).where(eq(followedArtists.artistKey, key))
}

export async function listFollowedArtists(db: Database) {
  return db.select().from(followedArtists).orderBy(followedArtists.lastCheckedAt)
}

export async function markFollowChecked(db: Database, id: number): Promise<void> {
  await db
    .update(followedArtists)
    .set({ lastCheckedAt: new Date() })
    .where(eq(followedArtists.id, id))
}

/**
 * Library files below the preferred quality (or fake lossless) that haven't
 * been looked at for a week and have no upgrade already pending.
 */
export async function listUpgradeCandidates(
  db: Database,
  opts: { musicRoot: string; belowTiers: string[]; limit: number },
): Promise<LibraryTrackRow[]> {
  if (opts.belowTiers.length === 0) return []
  const root = `${opts.musicRoot.replace(/\/+$/, '')}/%`
  return db
    .select()
    .from(libraryTracks)
    .where(
      and(
        sql`${libraryTracks.path} LIKE ${root}`,
        inArray(libraryTracks.qualityTier, opts.belowTiers),
        isNull(libraryTracks.missingSince),
        sql`(${libraryTracks.upgradeCheckedAt} IS NULL OR ${libraryTracks.upgradeCheckedAt} < now() - interval '7 days')`,
        sql`NOT EXISTS (SELECT 1 FROM downloads d WHERE d.replaces_path = ${libraryTracks.path}
              AND (d.status IN ('queued','searching','downloading','importing')
                   OR (d.status IN ('not_found','failed') AND d.next_attempt_at IS NOT NULL)))`,
      ),
    )
    .orderBy(sql`${libraryTracks.upgradeCheckedAt} NULLS FIRST`)
    .limit(opts.limit)
}

export async function markUpgradeChecked(db: Database, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await db
    .update(libraryTracks)
    .set({ upgradeCheckedAt: new Date() })
    .where(inArray(libraryTracks.path, paths))
}
