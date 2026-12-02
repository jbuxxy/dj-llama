import { and, eq, getTableColumns, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import {
  type LibrarySyncCounts,
  libraryAlbumMatchOverrides,
  libraryAlbums,
  libraryArtists,
  libraryMatchOverrides,
  librarySyncState,
} from '@/db/schema'
import type { ReconciledAlbum } from './album-reconciler'
import type { ReconciledArtist, ReconcilerOverride } from './reconciler'

// Sources the app can actually build today (see buildPerUserLibrarySources /
// buildGlobalLibrarySources in src/index.ts). Removed integrations (Jellyfin,
// Emby, Subsonic) can leave orphaned rows behind in library_sync_state that
// can never sync again -- filtering by this list keeps a permanently-"failed"
// zombie source from resurfacing in the UI after its integration is gone.
const KNOWN_LIBRARY_SOURCE_IDS = new Set(['plex', 'lidarr', 'filesystem'])

type Db = import('@/db').Database
type ChunkInsertExecutor = Pick<Db, 'insert'>

const SQLITE_MAX_HOST_PARAMETERS = 32_766

export type LibrarySyncStateRow = {
  userId: number | null
  source: string
  lastSyncStartedAt: Date | null
  lastSyncCompletedAt: Date | null
  lastSyncStatus: string | null
  lastSyncError: string | null
  lastSyncCounts: LibrarySyncCounts | null
}

export type LibrarySyncStorePatch = Partial<{
  lastSyncStartedAt: Date | null
  lastSyncCompletedAt: Date | null
  lastSyncStatus: string | null
  lastSyncError: string | null
  lastSyncCounts: LibrarySyncCounts | null
}>

export interface LibrarySyncStore {
  // The previous snapshot's album rows for this source -- the sync reuses
  // their MusicBrainz match instead of re-resolving every album every run.
  listReconciledAlbums(userId: number | null, source: string): Promise<ReconciledAlbum[]>

  replaceLibrarySnapshot(
    userId: number | null,
    source: string,
    artists: ReconciledArtist[],
    albums: ReconciledAlbum[],
  ): Promise<LibrarySyncCounts>

  replaceLibraryArtists(
    userId: number | null,
    source: string,
    artists: ReconciledArtist[],
  ): Promise<LibrarySyncCounts>

  replaceLibraryAlbums(
    userId: number | null,
    source: string,
    albums: ReconciledAlbum[],
  ): Promise<{ total: number }>

  findReconciledByNormalizedName(
    userId: number,
    nameNormalized: string,
  ): Promise<Array<{ mbid: string; name: string; source: string }>>

  getLibrarySyncState(userId: number | null, source: string): Promise<LibrarySyncStateRow | null>

  upsertLibrarySyncState(
    userId: number | null,
    source: string,
    patch: LibrarySyncStorePatch,
  ): Promise<void>

  /** Marks any sync rows left in 'running' state as 'failed'. Call on boot so
   *  syncs interrupted by a crash or pod restart don't stay stuck forever. */
  clearRunningSyncStates(): Promise<number>

  getOverride(
    userId: number,
    source: string,
    sourceArtistId: string,
  ): Promise<ReconcilerOverride | null>

  getAllOverrides(userId: number): Promise<Map<string, ReconcilerOverride>>

  upsertOverride(
    userId: number,
    source: string,
    sourceArtistId: string,
    correctMbid: string | null,
    note?: string,
  ): Promise<void>

  deleteOverride(userId: number, source: string, sourceArtistId: string): Promise<void>

  upsertAlbumOverride(
    userId: number,
    source: string,
    sourceAlbumId: string,
    correctAlbumMbid: string | null,
    note?: string,
  ): Promise<void>

  deleteAlbumOverride(userId: number, source: string, sourceAlbumId: string): Promise<void>

  listAlbumOverrides(
    userId: number,
  ): Promise<Array<{ source: string; sourceAlbumId: string; correctAlbumMbid: string | null }>>

  getKnownMbidsForUser(userId: number): Promise<Set<string>>

  userHasAnySyncState(userId: number): Promise<boolean>

  userHasOwnSyncState(userId: number): Promise<boolean>

  listSyncStateForUser(userId: number): Promise<LibrarySyncStateRow[]>

  listUnreconciledForUser(userId: number): Promise<LibraryArtistRow[]>

  listUnreconciledAlbumsForUser(userId: number): Promise<LibraryAlbumRow[]>

  listOwnedAlbumsForArtist(
    userId: number,
    artistMbid: string,
  ): Promise<
    Array<{
      source: string
      sourceAlbumId: string
      albumMbid: string
      title: string
      releaseYear: number | null
      primaryType: string | null
    }>
  >
}

export type LibraryArtistRow = typeof libraryArtists.$inferSelect
export type LibraryAlbumRow = typeof libraryAlbums.$inferSelect

export function emptyLibrarySyncCounts(): LibrarySyncCounts {
  return {
    total: 0,
    matchedMbid: 0,
    matchedNameExact: 0,
    matchedNameAnchored: 0,
    matchedDisambiguated: 0,
    unreconciledAmbiguous: 0,
    unreconciledNoCandidate: 0,
    cacheHits: 0,
    mbApiCalls: 0,
    mbApiCallsFailed: 0,
  }
}

export function createLibrarySyncStore(database: Db): LibrarySyncStore {
  async function insertRowsInChunks<TRow extends Record<string, unknown>>(
    executor: ChunkInsertExecutor,
    table: typeof libraryArtists | typeof libraryAlbums,
    rows: TRow[],
  ): Promise<void> {
    if (rows.length === 0) return

    let columnsPerRow = 1
    for (const row of rows) {
      columnsPerRow = Math.max(columnsPerRow, Object.keys(row).length)
    }

    // Keep bulk inserts under SQLite's host-parameter ceiling so the same
    // sync path remains safe across supported and future database backends.
    const chunkSize = Math.max(1, Math.floor(SQLITE_MAX_HOST_PARAMETERS / columnsPerRow))

    for (let index = 0; index < rows.length; index += chunkSize) {
      await executor.insert(table).values(rows.slice(index, index + chunkSize) as never)
    }
  }

  function makeUserClause(userId: number | null) {
    return userId === null ? isNull(libraryArtists.userId) : eq(libraryArtists.userId, userId)
  }

  // Library sync used to DELETE every row for (user, source) and re-INSERT
  // the whole snapshot in one transaction on every run: thousands of row
  // writes plus index maintenance even when nothing changed, holding locks
  // the whole time -- and it reset per-row state like lastGapCheckAt (the
  // gap-fill rotation cursor) on every sync. Now it diffs against what's
  // stored: insert new rows, update only rows whose data changed, delete
  // rows that disappeared. A key-based upsert can't do this because
  // user_id is NULL for shared Lidarr rows and NULLs never conflict.
  type ArtistData = {
    name: string
    nameNormalized: string
    mbid: string | null
    matchMethod: string | null
    matchConfidence: number | null
    genres: string[] | null
  }
  type AlbumData = {
    sourceArtistId: string
    title: string
    titleNormalized: string
    albumMbid: string | null
    artistMbid: string | null
    releaseYear: number | null
    primaryType: string | null
    matchMethod: string | null
    matchConfidence: number | null
  }

  function sameValue(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
      return a.every((v, i) => v === b[i])
    }
    // match_confidence is a float4 column: 0.85 reads back as 0.8500000238,
    // which must not count as a change or every row would rewrite each sync.
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-5
    return (a ?? null) === (b ?? null)
  }

  function changed<T extends Record<string, unknown>>(stored: T, next: T): boolean {
    return Object.keys(next).some((k) => !sameValue(stored[k], next[k]))
  }

  async function diffSyncArtists(
    tx: Db,
    userId: number | null,
    source: string,
    artists: ReconciledArtist[],
  ): Promise<void> {
    const userClause = makeUserClause(userId)
    const existing = await tx
      .select()
      .from(libraryArtists)
      .where(and(userClause, eq(libraryArtists.source, source)))
    const byKey = new Map(existing.map((r) => [r.sourceArtistId, r]))
    const seen = new Set<string>()
    const inserts: Array<
      ArtistData & { userId: number | null; source: string; sourceArtistId: string }
    > = []
    const now = new Date()
    for (const a of artists) {
      // A duplicate id in one snapshot is inserted again (as the old
      // truncate-and-insert did) so the unique index rejects it and the
      // whole snapshot rolls back, instead of being silently merged.
      const duplicate = seen.has(a.sourceArtistId)
      seen.add(a.sourceArtistId)
      const data: ArtistData = {
        name: a.name,
        nameNormalized: a.nameNormalized,
        mbid: a.mbid,
        matchMethod: a.matchMethod,
        matchConfidence: a.matchConfidence,
        genres: a.genres ?? null,
      }
      const stored = byKey.get(a.sourceArtistId)
      if (!stored || duplicate) {
        inserts.push({ userId, source, sourceArtistId: a.sourceArtistId, ...data })
      } else if (changed(stored as unknown as ArtistData, data)) {
        await tx
          .update(libraryArtists)
          .set({ ...data, syncedAt: now })
          .where(eq(libraryArtists.id, stored.id))
      }
    }
    const removed = existing.filter((r) => !seen.has(r.sourceArtistId)).map((r) => r.id)
    for (let i = 0; i < removed.length; i += 1000) {
      await tx.delete(libraryArtists).where(inArray(libraryArtists.id, removed.slice(i, i + 1000)))
    }
    await insertRowsInChunks(tx, libraryArtists, inserts)
  }

  async function diffSyncAlbums(
    tx: Db,
    userId: number | null,
    source: string,
    albums: ReconciledAlbum[],
  ): Promise<void> {
    const userClause =
      userId === null ? isNull(libraryAlbums.userId) : eq(libraryAlbums.userId, userId)
    const existing = await tx
      .select()
      .from(libraryAlbums)
      .where(and(userClause, eq(libraryAlbums.source, source)))
    const byKey = new Map(existing.map((r) => [r.sourceAlbumId, r]))
    const seen = new Set<string>()
    const inserts: Array<
      AlbumData & { userId: number | null; source: string; sourceAlbumId: string }
    > = []
    const now = new Date()
    for (const album of albums) {
      // A duplicate id in one snapshot is inserted again (as the old
      // truncate-and-insert did) so the unique index rejects it and the
      // whole snapshot rolls back, instead of being silently merged.
      const duplicate = seen.has(album.sourceAlbumId)
      seen.add(album.sourceAlbumId)
      const data: AlbumData = {
        sourceArtistId: album.sourceArtistId,
        title: album.title,
        titleNormalized: album.titleNormalized,
        albumMbid: album.albumMbid,
        artistMbid: album.artistMbid,
        releaseYear: album.releaseYear,
        primaryType: album.primaryType,
        matchMethod: album.matchMethod,
        matchConfidence: album.matchConfidence,
      }
      const stored = byKey.get(album.sourceAlbumId)
      if (!stored || duplicate) {
        inserts.push({ userId, source, sourceAlbumId: album.sourceAlbumId, ...data })
      } else if (changed(stored as unknown as AlbumData, data)) {
        await tx
          .update(libraryAlbums)
          .set({ ...data, syncedAt: now })
          .where(eq(libraryAlbums.id, stored.id))
      }
    }
    const removed = existing.filter((r) => !seen.has(r.sourceAlbumId)).map((r) => r.id)
    for (let i = 0; i < removed.length; i += 1000) {
      await tx.delete(libraryAlbums).where(inArray(libraryAlbums.id, removed.slice(i, i + 1000)))
    }
    await insertRowsInChunks(tx, libraryAlbums, inserts)
  }

  function countArtists(artists: ReconciledArtist[]): LibrarySyncCounts {
    const counts = emptyLibrarySyncCounts()
    for (const a of artists) {
      counts.total += 1
      switch (a.matchMethod) {
        case 'mbid':
          counts.matchedMbid += 1
          break
        case 'name_exact':
          counts.matchedNameExact += 1
          break
        case 'name_anchored':
          counts.matchedNameAnchored += 1
          break
        case 'name_disambiguated':
          counts.matchedDisambiguated += 1
          break
        case null:
          if (a.unreconciledReason === 'ambiguous') counts.unreconciledAmbiguous += 1
          else if (a.unreconciledReason === 'no_candidate') counts.unreconciledNoCandidate += 1
          break
      }
    }
    return counts
  }

  async function getLibrarySyncState(
    userId: number | null,
    source: string,
  ): Promise<LibrarySyncStateRow | null> {
    const userClause =
      userId === null ? isNull(librarySyncState.userId) : eq(librarySyncState.userId, userId)
    const rows = await database
      .select()
      .from(librarySyncState)
      .where(and(userClause, eq(librarySyncState.source, source)))
      .limit(1)
    const row = rows[0]
    if (!row) return null
    return row as LibrarySyncStateRow
  }

  async function getOverride(
    userId: number,
    source: string,
    sourceArtistId: string,
  ): Promise<ReconcilerOverride | null> {
    const rows = await database
      .select()
      .from(libraryMatchOverrides)
      .where(
        and(
          eq(libraryMatchOverrides.userId, userId),
          eq(libraryMatchOverrides.source, source),
          eq(libraryMatchOverrides.sourceArtistId, sourceArtistId),
        ),
      )
      .limit(1)
    const row = rows[0]
    return row ? { correctMbid: row.correctMbid } : null
  }

  return {
    async listReconciledAlbums(userId, source) {
      const userClause =
        userId === null ? isNull(libraryAlbums.userId) : eq(libraryAlbums.userId, userId)
      const rows = await database
        .select()
        .from(libraryAlbums)
        .where(and(userClause, eq(libraryAlbums.source, source)))
      return rows.map((r) => ({
        sourceAlbumId: r.sourceAlbumId,
        sourceArtistId: r.sourceArtistId,
        title: r.title,
        titleNormalized: r.titleNormalized,
        albumMbid: r.albumMbid,
        artistMbid: r.artistMbid ?? '',
        releaseYear: r.releaseYear,
        primaryType: r.primaryType as ReconciledAlbum['primaryType'],
        matchMethod: r.matchMethod as ReconciledAlbum['matchMethod'],
        matchConfidence: r.matchConfidence,
      }))
    },

    async replaceLibrarySnapshot(userId, source, artists, albums) {
      const counts = countArtists(artists)
      counts.albumsSynced = albums.length

      await database.transaction(async (tx) => {
        await diffSyncArtists(tx as unknown as Db, userId, source, artists)
        await diffSyncAlbums(tx as unknown as Db, userId, source, albums)
      })

      return counts
    },

    async replaceLibraryArtists(userId, source, artists) {
      const counts = countArtists(artists)

      await database.transaction(async (tx) => {
        await diffSyncArtists(tx as unknown as Db, userId, source, artists)
      })

      return counts
    },

    async replaceLibraryAlbums(userId, source, albums) {
      await database.transaction(async (tx) => {
        await diffSyncAlbums(tx as unknown as Db, userId, source, albums)
      })

      return { total: albums.length }
    },

    async findReconciledByNormalizedName(userId, nameNormalized) {
      const rows = await database
        .select({
          mbid: libraryArtists.mbid,
          name: libraryArtists.name,
          source: libraryArtists.source,
        })
        .from(libraryArtists)
        .where(
          and(
            eq(libraryArtists.nameNormalized, nameNormalized),
            isNotNull(libraryArtists.mbid),
            or(eq(libraryArtists.userId, userId), isNull(libraryArtists.userId)),
          ),
        )
      return rows.filter(
        (r): r is { mbid: string; name: string; source: string } => r.mbid !== null,
      )
    },

    getLibrarySyncState,

    async upsertLibrarySyncState(userId, source, patch) {
      // Atomic upsert on the (user_id, source) natural key. The unique index
      // is NULLS NOT DISTINCT so the ON CONFLICT target matches both null and
      // non-null user_id rows without the old check-then-write race.
      await database
        .insert(librarySyncState)
        .values({
          userId,
          source,
          lastSyncStartedAt: patch.lastSyncStartedAt ?? null,
          lastSyncCompletedAt: patch.lastSyncCompletedAt ?? null,
          lastSyncStatus: patch.lastSyncStatus ?? null,
          lastSyncError: patch.lastSyncError ?? null,
          lastSyncCounts: patch.lastSyncCounts ?? null,
        })
        .onConflictDoUpdate({
          target: [librarySyncState.userId, librarySyncState.source],
          set: patch,
        })
    },

    async clearRunningSyncStates() {
      const rows = await database
        .update(librarySyncState)
        .set({
          lastSyncStatus: 'failed',
          lastSyncError: 'Interrupted by server restart',
        })
        .where(eq(librarySyncState.lastSyncStatus, 'running'))
        .returning({ source: librarySyncState.source })
      return rows.length
    },

    getOverride,

    async getAllOverrides(userId) {
      const rows = await database
        .select()
        .from(libraryMatchOverrides)
        .where(eq(libraryMatchOverrides.userId, userId))
      const map = new Map<string, ReconcilerOverride>()
      for (const r of rows) {
        map.set(`${r.source}:${r.sourceArtistId}`, { correctMbid: r.correctMbid })
      }
      return map
    },

    async upsertOverride(userId, source, sourceArtistId, correctMbid, note) {
      await database
        .insert(libraryMatchOverrides)
        .values({
          userId,
          source,
          sourceArtistId,
          correctMbid,
          note: note ?? null,
        })
        .onConflictDoUpdate({
          target: [
            libraryMatchOverrides.userId,
            libraryMatchOverrides.source,
            libraryMatchOverrides.sourceArtistId,
          ],
          set: { correctMbid, note: note ?? null, updatedAt: new Date() },
        })
    },

    async deleteOverride(userId, source, sourceArtistId) {
      await database
        .delete(libraryMatchOverrides)
        .where(
          and(
            eq(libraryMatchOverrides.userId, userId),
            eq(libraryMatchOverrides.source, source),
            eq(libraryMatchOverrides.sourceArtistId, sourceArtistId),
          ),
        )
    },

    async upsertAlbumOverride(userId, source, sourceAlbumId, correctAlbumMbid, note) {
      await database
        .insert(libraryAlbumMatchOverrides)
        .values({
          userId,
          source,
          sourceAlbumId,
          correctAlbumMbid,
          note: note ?? null,
        })
        .onConflictDoUpdate({
          target: [
            libraryAlbumMatchOverrides.userId,
            libraryAlbumMatchOverrides.source,
            libraryAlbumMatchOverrides.sourceAlbumId,
          ],
          set: { correctAlbumMbid, note: note ?? null, updatedAt: new Date() },
        })
    },

    async deleteAlbumOverride(userId, source, sourceAlbumId) {
      await database
        .delete(libraryAlbumMatchOverrides)
        .where(
          and(
            eq(libraryAlbumMatchOverrides.userId, userId),
            eq(libraryAlbumMatchOverrides.source, source),
            eq(libraryAlbumMatchOverrides.sourceAlbumId, sourceAlbumId),
          ),
        )
    },

    async listAlbumOverrides(userId) {
      return database
        .select({
          source: libraryAlbumMatchOverrides.source,
          sourceAlbumId: libraryAlbumMatchOverrides.sourceAlbumId,
          correctAlbumMbid: libraryAlbumMatchOverrides.correctAlbumMbid,
        })
        .from(libraryAlbumMatchOverrides)
        .where(eq(libraryAlbumMatchOverrides.userId, userId))
    },

    async getKnownMbidsForUser(userId) {
      const rows = await database
        .select({ mbid: libraryArtists.mbid })
        .from(libraryArtists)
        .where(
          and(
            isNotNull(libraryArtists.mbid),
            or(eq(libraryArtists.userId, userId), isNull(libraryArtists.userId)),
          ),
        )
      const set = new Set<string>()
      for (const r of rows) {
        if (r.mbid) set.add(r.mbid)
      }
      return set
    },

    async userHasAnySyncState(userId) {
      const rows = await database
        .select({ id: librarySyncState.id })
        .from(librarySyncState)
        .where(or(eq(librarySyncState.userId, userId), isNull(librarySyncState.userId)))
        .limit(1)
      return rows.length > 0
    },

    // Unlike userHasAnySyncState this ignores global (userId=null) states:
    // first-sync detection must ask whether THIS user's own sources ever
    // synced, not whether any library data is visible to them.
    async userHasOwnSyncState(userId) {
      const rows = await database
        .select({ id: librarySyncState.id })
        .from(librarySyncState)
        .where(eq(librarySyncState.userId, userId))
        .limit(1)
      return rows.length > 0
    },

    async listSyncStateForUser(userId) {
      const rows = await database
        .select()
        .from(librarySyncState)
        .where(or(eq(librarySyncState.userId, userId), isNull(librarySyncState.userId)))
      return rows.filter((row) => KNOWN_LIBRARY_SOURCE_IDS.has(row.source)) as LibrarySyncStateRow[]
    },

    async listUnreconciledForUser(userId) {
      return database
        .select({ ...getTableColumns(libraryArtists) })
        .from(libraryArtists)
        .leftJoin(
          libraryMatchOverrides,
          and(
            eq(libraryMatchOverrides.userId, userId),
            eq(libraryMatchOverrides.source, libraryArtists.source),
            eq(libraryMatchOverrides.sourceArtistId, libraryArtists.sourceArtistId),
          ),
        )
        .where(
          and(
            isNull(libraryArtists.mbid),
            or(eq(libraryArtists.userId, userId), isNull(libraryArtists.userId)),
            isNull(libraryMatchOverrides.id),
          ),
        )
    },

    async listUnreconciledAlbumsForUser(userId) {
      return database
        .select({ ...getTableColumns(libraryAlbums) })
        .from(libraryAlbums)
        .leftJoin(
          libraryAlbumMatchOverrides,
          and(
            eq(libraryAlbumMatchOverrides.userId, userId),
            eq(libraryAlbumMatchOverrides.source, libraryAlbums.source),
            eq(libraryAlbumMatchOverrides.sourceAlbumId, libraryAlbums.sourceAlbumId),
          ),
        )
        .where(
          and(
            isNull(libraryAlbums.albumMbid),
            or(eq(libraryAlbums.userId, userId), isNull(libraryAlbums.userId)),
            isNull(libraryAlbumMatchOverrides.id),
          ),
        )
    },

    async listOwnedAlbumsForArtist(userId, artistMbid) {
      // Strictly this user's own synced library (e.g. their personal Plex
      // account) -- deliberately NOT falling back to isNull(userId) rows.
      // Those belong to global sources like Lidarr, which is a shared,
      // ownerless household collection: including it here would count an
      // album as "owned" by every user just because someone else's Lidarr
      // request downloaded it, which is wrong for a per-user "you own this"
      // signal.
      const rows = await database
        .select({
          source: libraryAlbums.source,
          sourceAlbumId: libraryAlbums.sourceAlbumId,
          albumMbid: libraryAlbums.albumMbid,
          title: libraryAlbums.title,
          releaseYear: libraryAlbums.releaseYear,
          primaryType: libraryAlbums.primaryType,
        })
        .from(libraryAlbums)
        .where(
          and(
            eq(libraryAlbums.artistMbid, artistMbid),
            eq(libraryAlbums.primaryType, 'Album'),
            isNotNull(libraryAlbums.albumMbid),
            eq(libraryAlbums.userId, userId),
          ),
        )

      return rows.filter(
        (
          row,
        ): row is {
          source: string
          sourceAlbumId: string
          albumMbid: string
          title: string
          releaseYear: number | null
          primaryType: string | null
        } => row.albumMbid !== null,
      )
    },
  }
}
