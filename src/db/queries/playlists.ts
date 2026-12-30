import { and, asc, desc, eq, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { sequenceFeaturesFor } from '@/core/audio/plex-sonic'
import type { Database } from '@/db'
import type { PlaylistConfig, PlaylistStrategy } from '@/db/schema'
import { playlists, playlistTracks, plexTrackSonic, trackFeatures, users } from '@/db/schema'
import type { Cursor } from '@/server/helpers/pagination-cursor'

export type PlaylistInsert = {
  userId?: number | null
  name: string
  strategy: PlaylistStrategy
  targetIds?: number[]
  schedule?: string | null
  config?: PlaylistConfig | null
  enabled?: boolean
  autoPushToPlex?: boolean
  description?: string | null
  status?: string
}

export type PlaylistUpdate = Partial<
  Pick<
    PlaylistInsert,
    'name' | 'strategy' | 'targetIds' | 'schedule' | 'config' | 'enabled' | 'autoPushToPlex'
  > & {
    lastGeneratedAt: Date | null
    trackCount: number
    status: string
    pushedToPlex: boolean
    reviewExpiresAt: Date | null
    description: string | null
    coverUrl: string | null
    sourceGoneAt: Date | null
    sourceRetryAt: Date | null
  }
>

export type PlaylistRow = typeof playlists.$inferSelect

export type PlaylistTrackInsert = {
  playlistId: number
  artistName: string
  trackName?: string | null
  mbid?: string | null
  spotifyUri?: string | null
  deezerId?: string | null
  localPath?: string | null
  ratingKey?: string | null
  position: number
}

export type PlaylistTrackRow = typeof playlistTracks.$inferSelect

export async function createPlaylist(db: Database, data: PlaylistInsert): Promise<{ id: number }> {
  const [row] = await db
    .insert(playlists)
    .values({
      userId: data.userId ?? null,
      name: data.name,
      strategy: data.strategy,
      targetIds: data.targetIds ?? [],
      schedule: data.schedule ?? null,
      config: data.config ?? null,
      enabled: data.enabled ?? true,
      autoPushToPlex: data.autoPushToPlex ?? false,
      description: data.description ?? null,
      ...(data.status !== undefined ? { status: data.status } : {}),
    })
    .returning({ id: playlists.id })
  if (!row) throw new Error('createPlaylist: no row returned')
  return { id: row.id }
}

export async function getPlaylistsByUser(
  db: Database,
  userId: number,
  opts: { limit?: number; cursor?: Cursor | null } = {},
): Promise<PlaylistRow[]> {
  const conditions = [eq(playlists.userId, userId)]
  if (opts.cursor) {
    conditions.push(
      or(
        lt(playlists.createdAt, new Date(opts.cursor.ts)),
        and(eq(playlists.createdAt, new Date(opts.cursor.ts)), lt(playlists.id, opts.cursor.id)),
      ) as NonNullable<ReturnType<typeof or>>,
    )
  }
  const base = db
    .select()
    .from(playlists)
    .where(and(...conditions))
    .orderBy(desc(playlists.createdAt), desc(playlists.id))
  return opts.limit ? base.limit(opts.limit) : base
}

export async function getEnabledPlaylists(db: Database): Promise<PlaylistRow[]> {
  return db.select().from(playlists).where(eq(playlists.enabled, true))
}

/** False for a deleted playlist too. */
/** Whether schedules and re-syncs may run it: on, and not waiting for a lost source. */
export async function mayRunByItself(db: Database, id: number, now = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ enabled: playlists.enabled, sourceRetryAt: playlists.sourceRetryAt })
    .from(playlists)
    .where(eq(playlists.id, id))
  return row?.enabled === true && !(row.sourceRetryAt && row.sourceRetryAt > now)
}

export type ImportedPlaylistWithOwner = PlaylistRow & { ownerUsername: string }

// Admin oversight view (Playlists page, admin-only section): every OTHER
// user's imported playlist in one place, so an admin can spot-check what's
// being mirrored into Plex without having to log in as each user. The
// requesting admin's own imports are excluded -- those already show in their
// personal Import a Playlist section higher up the same page, so listing
// them again here just duplicated the same rows.
export async function getImportedPlaylistsWithOwners(
  db: Database,
  opts: { excludeUserId?: number } = {},
): Promise<ImportedPlaylistWithOwner[]> {
  const conditions = [eq(playlists.strategy, 'import')]
  if (opts.excludeUserId != null) {
    conditions.push(ne(playlists.userId, opts.excludeUserId))
  }
  const rows = await db
    .select({ playlist: playlists, ownerUsername: users.username })
    .from(playlists)
    .innerJoin(users, eq(playlists.userId, users.id))
    .where(and(...conditions))
    .orderBy(desc(playlists.createdAt))
  return rows.map((r) => ({ ...r.playlist, ownerUsername: r.ownerUsername }))
}

export type TrackAudio = {
  bpm: number | null
  camelot: string | null
  keyName: string | null
  energy: number | null
  /** Gracenote mood tags from Plex. */
  moods?: string[]
  /** Plex says no vocals (only once Plex's voice flag is live). */
  instrumental?: boolean
}

export type PlaylistTrackWithAudio = PlaylistTrackRow & { audio: TrackAudio | null }

export async function getPlaylistWithTracks(
  db: Database,
  playlistId: number,
): Promise<{ playlist: PlaylistRow; tracks: PlaylistTrackWithAudio[] } | null> {
  const [playlist] = await db.select().from(playlists).where(eq(playlists.id, playlistId))
  if (!playlist) return null

  // Audio features (DJ ordering, core/audio) ride along for the BPM/key
  // badges and the energy arc: our analysis for BPM/key, energy blended with
  // Plex's loudness/mood data (which covers tracks we haven't analyzed).
  const rows = await db
    .select({
      track: playlistTracks,
      features: trackFeatures,
      sonic: plexTrackSonic,
    })
    .from(playlistTracks)
    .leftJoin(trackFeatures, eq(trackFeatures.ratingKey, playlistTracks.ratingKey))
    .leftJoin(plexTrackSonic, eq(plexTrackSonic.ratingKey, playlistTracks.ratingKey))
    .where(eq(playlistTracks.playlistId, playlistId))
    .orderBy(asc(playlistTracks.position))

  return {
    playlist,
    tracks: rows.map((r) => {
      const f = sequenceFeaturesFor(r.features ?? undefined, r.sonic ?? undefined)
      const audio =
        f && (f.bpm != null || f.camelot != null || f.energy != null)
          ? {
              bpm: f.bpm,
              camelot: f.camelot,
              keyName: r.features?.keyName ?? null,
              energy: f.energy,
              moods: r.sonic?.moods.slice(0, 3) ?? [],
              instrumental: r.sonic?.hasVocals === false,
            }
          : null
      return { ...r.track, audio }
    }),
  }
}

export async function updatePlaylist(
  db: Database,
  id: number,
  data: PlaylistUpdate,
): Promise<void> {
  await db.update(playlists).set(data).where(eq(playlists.id, id))
}

export async function deletePlaylist(db: Database, id: number): Promise<void> {
  await db.delete(playlists).where(eq(playlists.id, id))
}

export async function replacePlaylistTracks(
  db: Database,
  playlistId: number,
  tracks: PlaylistTrackInsert[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(playlistTracks).where(eq(playlistTracks.playlistId, playlistId))
    if (tracks.length > 0) {
      await tx.insert(playlistTracks).values(
        tracks.map((t, i) => ({
          playlistId,
          artistName: t.artistName,
          trackName: t.trackName ?? null,
          mbid: t.mbid ?? null,
          spotifyUri: t.spotifyUri ?? null,
          deezerId: t.deezerId ?? null,
          localPath: t.localPath ?? null,
          // The Plex track, so the detail page can join audio features and
          // the nightly crawl knows which tracks are in playlists.
          ratingKey: t.ratingKey ?? null,
          position: i,
        })),
      )
    }
  })
}

// pending_review rows whose review window has lapsed -- reviewExpiresAt is
// always null for 'active' rows and for ai_prompt/seasonal playlists (which
// never use this expiry mechanism), so this only ever matches auto-generated,
// non-auto-added playlists nobody acted on in time.
export async function getExpiredReviewPlaylists(db: Database, now: Date): Promise<PlaylistRow[]> {
  return db
    .select()
    .from(playlists)
    .where(
      and(
        eq(playlists.status, 'pending_review'),
        isNotNull(playlists.reviewExpiresAt),
        lt(playlists.reviewExpiresAt, now),
      ),
    )
}

// Returns enabled playlists that have never been generated or whose last
// generation was more than 7 days ago. The scheduler does finer cron
// evaluation on top of this.
export async function getPlaylistsDueForGeneration(db: Database): Promise<PlaylistRow[]> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const rows = await db
    .select()
    .from(playlists)
    .where(
      and(
        eq(playlists.enabled, true),
        or(isNull(playlists.lastGeneratedAt), lt(playlists.lastGeneratedAt, sevenDaysAgo)),
      ),
    )
  return rows
}

/** Distinct Plex ratingKeys across a user's playlists, most recently generated first. */
export async function getPlaylistRatingKeys(
  db: Database,
  userId: number,
  limit: number,
): Promise<string[]> {
  const rows = await db
    .select({ ratingKey: playlistTracks.ratingKey, at: playlists.lastGeneratedAt })
    .from(playlistTracks)
    .innerJoin(playlists, eq(playlists.id, playlistTracks.playlistId))
    .where(and(eq(playlists.userId, userId), isNotNull(playlistTracks.ratingKey)))
    .orderBy(sql`${playlists.lastGeneratedAt} desc nulls last`, asc(playlistTracks.position))
  const out = new Set<string>()
  for (const r of rows) {
    if (r.ratingKey) out.add(r.ratingKey)
    if (out.size >= limit) break
  }
  return [...out]
}
