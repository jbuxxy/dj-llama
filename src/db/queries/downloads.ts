import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { Database } from '@/db'
import { downloads, libraryTracks } from '@/db/schema'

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

export const MAX_ATTEMPTS = 6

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
  const key =
    input.kind === 'album' && input.upc
      ? eq(downloads.upc, input.upc)
      : input.isrc
        ? eq(downloads.isrc, input.isrc)
        : null
  if (key) {
    const [existing] = await db
      .select()
      .from(downloads)
      .where(and(eq(downloads.kind, input.kind), key, inArray(downloads.status, ACTIVE)))
      .limit(1)
    if (existing) return { row: existing, created: false }
  }
  const [row] = await db.insert(downloads).values(input).returning()
  if (!row) throw new Error('enqueueDownload: no row returned')
  return { row, created: true }
}

/**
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
             AND next_attempt_at IS NOT NULL AND next_attempt_at <= now()
             AND attempts < ${MAX_ATTEMPTS})
      ORDER BY (status = 'queued') DESC, created_at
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
  await db
    .insert(libraryTracks)
    .values(input)
    .onConflictDoUpdate({ target: libraryTracks.path, set: { ...input } })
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
  wanted: { isrc?: string | null; matchKey: string; durationMs?: number | null },
): Promise<LibraryTrackRow | null> {
  const rows = await db
    .select()
    .from(libraryTracks)
    .where(
      or(
        wanted.isrc ? eq(libraryTracks.isrc, wanted.isrc) : undefined,
        eq(libraryTracks.matchKey, wanted.matchKey),
      ),
    )
    .limit(20)
  if (wanted.isrc) {
    const byIsrc = rows.find((r) => r.isrc === wanted.isrc)
    if (byIsrc) return byIsrc
  }
  return (
    rows.find(
      (r) =>
        r.matchKey === wanted.matchKey &&
        (wanted.durationMs == null ||
          r.durationMs == null ||
          Math.abs(r.durationMs - wanted.durationMs) <= DUPLICATE_DURATION_TOLERANCE_MS),
    ) ?? null
  )
}

export async function countLibraryTracks(db: Database): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(libraryTracks)
    .where(isNotNull(libraryTracks.path))
  return row?.n ?? 0
}
