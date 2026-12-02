import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import type { GenreFeedback } from '@/core/pipeline/score'
import type { RejectionReason } from '@/core/recommendations/rejection-reasons'
import { isValidStatus, parseStatusFilter } from '@/core/recommendations/statuses'
import type { Database, DbOrTx } from '@/db'
import {
  artistBlocks,
  artistMetadata,
  artists,
  recommendationBatches,
  recommendations,
} from '@/db/schema'
import { createAlbumBlock, getBlockedAlbumKeys } from './album-blocks'
import { getBlockedMbids } from './artist-blocks'
import { notifyUsers } from './change-events'
import { findOwnedAlbumsByName } from './library-ownership'

type RecommendationRow = typeof recommendations.$inferSelect
type ArtistRow = typeof artists.$inferSelect

export type RecommendationWithArtist = RecommendationRow & { artist: ArtistRow }
/** List rows carry a slimmed artist (see listArtistColumns). */
export type ListedArtist = Omit<
  ArtistRow,
  | 'topTracks'
  | 'description'
  | 'externalLinks'
  | 'wikidataId'
  | 'wikidataFetchedAt'
  | 'wikidataFailedAt'
>
export type ListedRecommendation = RecommendationRow & { artist: ListedArtist }

const DECADE_RANGES: Record<string, [number, number]> = {
  '60s': [1960, 1969],
  '70s': [1970, 1979],
  '80s': [1980, 1989],
  '90s': [1990, 1999],
  '00s': [2000, 2009],
  '10s': [2010, 2019],
  '20s+': [2020, 2099],
}

export function parseDecades(raw: string): Array<[number, number]> {
  return raw
    .split(',')
    .map((d) => DECADE_RANGES[d.trim()])
    .filter((v): v is [number, number] => v != null)
}

export type ListRecommendationsFilters = {
  status?: string
  batchId?: number
  userId?: number
  decades?: string
  kind?: 'artist' | 'album'
  sort?: 'score_desc' | 'score_asc' | 'created_desc' | 'acted_on_desc'
  limit?: number
  offset?: number
}

export type ListRecommendationsResult = {
  items: ListedRecommendation[]
  total: number
}

// List views (Discover cards, exports, batch summaries) never read the big
// per-artist JSON blobs -- top tracks, Wikidata description/links -- which are
// served by their own /artists/:id/* endpoints. Leaving them out keeps a
// 50-card page from dragging kilobytes of unused JSON per row.
const {
  topTracks: _topTracks,
  description: _description,
  externalLinks: _externalLinks,
  wikidataId: _wikidataId,
  wikidataFetchedAt: _wikidataFetchedAt,
  wikidataFailedAt: _wikidataFailedAt,
  ...listArtistColumns
} = getTableColumns(artists)

export async function listRecommendations(
  db: Database,
  filters: ListRecommendationsFilters = {},
): Promise<ListRecommendationsResult> {
  const {
    status,
    batchId,
    userId,
    decades,
    kind,
    sort = 'score_desc',
    limit = 20,
    offset = 0,
  } = filters

  const conditions = []
  if (status !== undefined) {
    if (status.includes(',')) {
      const filtered = parseStatusFilter(status)
      if (filtered.length > 0) {
        conditions.push(inArray(recommendations.status, filtered))
      }
    } else if (isValidStatus(status)) {
      conditions.push(eq(recommendations.status, status))
    }
  }
  if (batchId !== undefined) conditions.push(eq(recommendations.batchId, batchId))
  if (userId !== undefined) conditions.push(eq(recommendations.userId, userId))
  if (kind === 'artist' || kind === 'album') conditions.push(eq(recommendations.kind, kind))

  if (decades) {
    const ranges = parseDecades(decades)
    if (ranges.length > 0) {
      const orClauses = ranges.map(
        ([min, max]) => sql`(${artists.beginYear} >= ${min} AND ${artists.beginYear} <= ${max})`,
      )
      conditions.push(sql`(${sql.join(orClauses, sql` OR `)})`)
    }
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined

  const orderBy =
    sort === 'score_asc'
      ? recommendations.score
      : sort === 'created_desc'
        ? desc(recommendations.createdAt)
        : sort === 'acted_on_desc'
          ? desc(recommendations.actedOnAt)
          : desc(recommendations.score)

  const [rows, countRows] = await Promise.all([
    db
      .select({
        recommendation: recommendations,
        artist: listArtistColumns,
      })
      .from(recommendations)
      .innerJoin(artists, eq(recommendations.artistId, artists.id))
      .where(where)
      .orderBy(orderBy)
      .limit(limit)
      .offset(offset),
    decades
      ? db
          .select({ total: count() })
          .from(recommendations)
          .innerJoin(artists, eq(recommendations.artistId, artists.id))
          .where(where)
      : db.select({ total: count() }).from(recommendations).where(where),
  ])

  const items = rows.map((r) => ({ ...r.recommendation, artist: r.artist }))
  const total = countRows[0]?.total ?? 0

  return { items, total }
}

export async function getRecommendation(
  db: Database,
  id: number,
): Promise<RecommendationWithArtist | null> {
  const rows = await db
    .select({ recommendation: recommendations, artist: artists })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(eq(recommendations.id, id))
    .limit(1)

  const row = rows[0]
  if (!row) return null
  return { ...row.recommendation, artist: row.artist }
}

export type StatusUpdateExtra = {
  lidarrArtistId?: number
  lidarrError?: string
  targetActions?: Record<string, unknown>
}

export async function updateRecommendationStatus(
  db: Database,
  id: number,
  status: string,
  extra: StatusUpdateExtra = {},
): Promise<void> {
  const rows = await db
    .update(recommendations)
    .set({ status, actedOnAt: new Date(), ...extra })
    .where(eq(recommendations.id, id))
    .returning({ userId: recommendations.userId })
  notifyUsers(
    rows.map((r) => r.userId),
    { type: 'activity-updated' },
  )
}

export type RejectRecommendationParams = {
  recommendationId: number
  userId: number | undefined
  reason: RejectionReason | null
  reasonText: string | null
  permanent: boolean
}

/**
 * Transactional reject: marks the recommendation rejected with a structured
 * reason, and (when permanent=true) blocks the rejected recommendation's
 * kind forever: album_blocks for an album-kind rec with a release group,
 * artist_blocks otherwise.
 *
 * Returns the artistId of the rejected recommendation, or null if no row matched.
 */
export async function rejectRecommendation(
  db: Database,
  params: RejectRecommendationParams,
): Promise<number | null> {
  let ownerId: number | null = null
  const artistId = await db.transaction(async (tx) => {
    const conditions = [eq(recommendations.id, params.recommendationId)]
    if (params.userId !== undefined) {
      conditions.push(eq(recommendations.userId, params.userId))
    }
    const [rec] = await tx
      .update(recommendations)
      .set({
        status: 'rejected',
        rejectionReason: params.reason,
        rejectionReasonText: params.reasonText,
        actedOnAt: new Date(),
      })
      .where(and(...conditions))
      .returning({
        artistId: recommendations.artistId,
        kind: recommendations.kind,
        releaseGroupMbid: recommendations.recommendedReleaseGroupId,
        userId: recommendations.userId,
      })
    if (!rec) return null
    ownerId = rec.userId

    if (params.permanent && params.userId !== undefined) {
      // Album recs without a release group (e.g. legacy rows) can't be
      // album-blocked, so fall back to the artist block rather than silently
      // dropping the permanent-reject intent.
      if (rec.kind === 'album' && rec.releaseGroupMbid) {
        await createAlbumBlock(tx, {
          userId: params.userId,
          artistId: rec.artistId,
          releaseGroupMbid: rec.releaseGroupMbid,
          reason: params.reason ?? undefined,
          reasonText: params.reasonText ?? undefined,
          source: 'rejection',
        })
      } else {
        await tx
          .insert(artistBlocks)
          .values({
            userId: params.userId,
            artistId: rec.artistId,
            reason: params.reason,
            reasonText: params.reasonText,
            source: 'rejection',
          })
          .onConflictDoUpdate({
            target: [artistBlocks.userId, artistBlocks.artistId],
            set: {
              reason: params.reason,
              reasonText: params.reasonText,
              blockedAt: new Date(),
            },
          })
      }
    }
    return rec.artistId
  })
  // After commit, so a tab that refetches immediately sees the new state.
  notifyUsers([ownerId], { type: 'activity-updated' })
  return artistId
}

export async function bulkUpdateStatus(db: Database, ids: number[], status: string): Promise<void> {
  if (ids.length === 0) return
  const rows = await db
    .update(recommendations)
    .set({ status, actedOnAt: new Date() })
    .where(inArray(recommendations.id, ids))
    .returning({ userId: recommendations.userId })
  notifyUsers(
    rows.map((r) => r.userId),
    { type: 'activity-updated' },
  )
}

/**
 * Hard-deletes recommendation rows outright (used by "Clear All" for a true
 * fresh start) rather than marking them rejected -- a bulk reject would also
 * feed the rejected-artist cooldown and per-genre feedback tallies, which is
 * wrong for a batch the user never actually looked at.
 */
export async function bulkDelete(db: Database, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0
  const deleted = await db
    .delete(recommendations)
    .where(inArray(recommendations.id, ids))
    .returning({ userId: recommendations.userId })
  notifyUsers(
    deleted.map((r) => r.userId),
    { type: 'activity-updated' },
  )
  return deleted.length
}

export async function getGenreFeedbackHistory(
  db: Database,
  userId?: number,
): Promise<Map<string, GenreFeedback>> {
  // Pushing the per-genre tally into SQL via unnest lets Postgres do the
  // hash-aggregate work - JS side only walks the reduced result.
  const userFilter = userId !== undefined ? sql`AND r.user_id = ${userId}` : sql``
  const result = await db.execute(sql`
    SELECT
      genre,
      -- Listening outcomes sharpen the approve rate: a keeper counts as a
      -- second approval, an approval that was never played as half a rejection.
      (COUNT(*) + COUNT(*) FILTER (WHERE r.outcome = 'keeper')
        + 0.5 * COUNT(*) FILTER (WHERE r.outcome = 'unplayed'))::float AS total,
      (COUNT(CASE WHEN r.status IN ('approved', 'added_to_lidarr') THEN 1 END)
        + COUNT(*) FILTER (WHERE r.outcome = 'keeper'))::float AS approved,
      COUNT(CASE WHEN r.status = 'rejected'
                  AND r.rejection_reason IN ('tried_didnt_like', 'wrong_style')
                 THEN 1 END)::int AS strong_negative
    FROM recommendations r
    JOIN artists a ON a.id = r.artist_id
    CROSS JOIN LATERAL unnest(a.genres) AS genre
    WHERE r.acted_on_at IS NOT NULL
      AND a.genres IS NOT NULL
      ${userFilter}
    GROUP BY genre
  `)

  const genreMap = new Map<string, GenreFeedback>()
  for (const row of result.rows as Array<{
    genre: string
    total: number
    approved: number
    strong_negative: number
  }>) {
    genreMap.set(row.genre, {
      approved: row.approved,
      total: row.total,
      strongNegative: row.strong_negative,
    })
  }
  return genreMap
}

export async function filterOwnedIds(
  db: Database,
  ids: number[],
  userId: number | undefined,
): Promise<number[]> {
  if (ids.length === 0) return []

  const conditions = [inArray(recommendations.id, ids)]
  if (userId !== undefined) {
    conditions.push(
      sql`(${recommendations.userId} IS NULL OR ${recommendations.userId} = ${userId})`,
    )
  }

  const rows = await db
    .select({ id: recommendations.id })
    .from(recommendations)
    .where(and(...conditions))

  return rows.map((r) => r.id)
}

export async function getRejectedArtistMbids(
  db: Database,
  cooldownDays: number,
): Promise<Set<string>> {
  const cutoff = new Date(Date.now() - cooldownDays * 24 * 60 * 60 * 1000)

  const rows = await db
    .select({ mbid: artists.mbid })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(and(eq(recommendations.status, 'rejected'), gte(recommendations.actedOnAt, cutoff)))

  return new Set(rows.map((r) => r.mbid))
}

export type GenreArtistResult = {
  name: string
  mbid: string
  imageUrl: string | null
  score: number
  genres: string[] | null
  aiReasoning: string | null
  streamingUrls: Record<string, string> | null
}

export type GenreArtistView = 'recommended' | 'trending' | 'deep_cuts'

/**
 * Returns artists from the recommendations table for a given genre, scoped by view:
 *  - recommended: approved artists not yet added to the library, sorted by score desc
 *  - trending: any status, batches from last 30 days, sorted by score desc
 *  - deep_cuts: pending artists with low spotify popularity or few genre tags
 */
export async function getGenreArtists(
  db: Database,
  genreName: string,
  view: GenreArtistView,
  limit = 20,
  userId?: number,
): Promise<GenreArtistResult[]> {
  const genreCondition = sql`EXISTS (
    SELECT 1 FROM unnest(${artists.genres}) g WHERE lower(g) = lower(${genreName})
  )`

  if (view === 'recommended') {
    const userCondition = userId ? eq(recommendations.userId, userId) : sql`TRUE`
    const rows = await db
      .select({
        name: artists.name,
        mbid: artists.mbid,
        imageUrl: artists.imageUrl,
        score: recommendations.score,
        genres: artists.genres,
        aiReasoning: recommendations.aiReasoning,
        streamingUrls: artists.streamingUrls,
      })
      .from(recommendations)
      .innerJoin(artists, eq(recommendations.artistId, artists.id))
      .where(and(genreCondition, eq(recommendations.status, 'approved'), userCondition))
      .orderBy(desc(recommendations.score))
      .limit(limit)
    return rows
  }

  if (view === 'trending') {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const rows = await db
      .select({
        name: artists.name,
        mbid: artists.mbid,
        imageUrl: artists.imageUrl,
        score: recommendations.score,
        genres: artists.genres,
        aiReasoning: recommendations.aiReasoning,
        streamingUrls: artists.streamingUrls,
      })
      .from(recommendations)
      .innerJoin(artists, eq(recommendations.artistId, artists.id))
      .innerJoin(recommendationBatches, eq(recommendations.batchId, recommendationBatches.id))
      .where(and(genreCondition, gte(recommendationBatches.createdAt, cutoff)))
      .orderBy(desc(recommendations.score))
      .limit(limit)
    return rows
  }

  // deep_cuts: pending recs with either low spotify popularity or few genre tags
  const rows = await db
    .select({
      name: artists.name,
      mbid: artists.mbid,
      imageUrl: artists.imageUrl,
      score: recommendations.score,
      genres: artists.genres,
      aiReasoning: recommendations.aiReasoning,
      streamingUrls: artists.streamingUrls,
      spotifyPopularity: artistMetadata.spotifyPopularity,
    })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    // artistMetadata.nameNormalized is already lowercased at write time; the
    // extra lower() wrapper would defeat any btree index on the column.
    .leftJoin(artistMetadata, sql`${artistMetadata.nameNormalized} = lower(${artists.name})`)
    .where(
      and(
        genreCondition,
        eq(recommendations.status, 'pending'),
        sql`(
          ${artistMetadata.spotifyPopularity} IS NULL
          OR ${artistMetadata.spotifyPopularity} < 30
          OR array_length(${artists.genres}, 1) <= 3
        )`,
      ),
    )
    .orderBy(desc(recommendations.score))
    .limit(limit)

  return rows.map(({ spotifyPopularity: _sp, ...r }) => r)
}

export type InsertRecommendationData = {
  artistId: number
  batchId: number
  score: number
  sources: Record<string, number>
  aiReasoning?: string
  status: string
  userId?: number
  recommendedReleaseGroupId?: string
  recommendedReleaseGroupTitle?: string
  recommendedCoverUrl?: string
  kind?: 'artist' | 'album'
}

export async function insertRecommendation(
  db: DbOrTx,
  data: InsertRecommendationData,
): Promise<void> {
  await db.insert(recommendations).values({
    artistId: data.artistId,
    batchId: data.batchId,
    score: data.score,
    sources: data.sources,
    aiReasoning: data.aiReasoning,
    status: data.status,
    userId: data.userId,
    recommendedReleaseGroupId: data.recommendedReleaseGroupId,
    recommendedReleaseGroupTitle: data.recommendedReleaseGroupTitle,
    recommendedCoverUrl: data.recommendedCoverUrl,
    kind: data.kind ?? 'artist',
  })
}

/**
 * Release-group MBIDs of existing album-kind recommendations, for album dedup.
 * Scoped to the given user (plus global/null-user recs). If `userId` is omitted,
 * returns the set across ALL users — only safe for global passes, NOT per-user dedup.
 */
export async function getExistingAlbumReleaseGroupMbids(
  db: Database,
  userId?: number,
): Promise<Set<string>> {
  const conditions: SQL[] = [eq(recommendations.kind, 'album')]
  if (userId !== undefined) {
    // biome-ignore lint/style/noNonNullAssertion: or() with two non-null args always returns SQL, never undefined
    conditions.push(or(eq(recommendations.userId, userId), isNull(recommendations.userId))!)
  }
  const rows = await db
    .select({ rg: recommendations.recommendedReleaseGroupId })
    .from(recommendations)
    .where(and(...conditions))
  return new Set(rows.map((r) => r.rg).filter((rg): rg is string => Boolean(rg)))
}

// --- Discover queue: a cap on undecided picks, and expiry ------------------

const DAY_MS = 24 * 60 * 60 * 1000
/** How long an expired pick stays away before it can come back. */
export const EXPIRED_PICK_COOLDOWN_DAYS = 14

/**
 * Undecided picks older than `days` leave Discover as 'expired'. Not a
 * rejection: no cooldown on the artist, nothing learned from it.
 */
export async function expireStalePicks(
  db: Database,
  days: number,
  userId?: number,
): Promise<number> {
  const conditions: SQL[] = [
    eq(recommendations.status, 'pending'),
    lt(recommendations.createdAt, new Date(Date.now() - days * DAY_MS)),
  ]
  if (userId !== undefined) conditions.push(eq(recommendations.userId, userId))
  const rows = await db
    .update(recommendations)
    .set({ status: 'expired', expiredAt: new Date() })
    .where(and(...conditions))
    .returning({ id: recommendations.id })
  return rows.length
}

export async function countPendingPicks(db: Database, userId: number): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(recommendations)
    .where(and(eq(recommendations.userId, userId), eq(recommendations.status, 'pending')))
  return row?.n ?? 0
}

/**
 * Bring back up to `slots` expired picks, best score first, once they've
 * been away long enough -- skipping any whose album is now owned, blocked,
 * or back on Discover another way. Returns how many came back.
 */
export async function reviveExpiredPicks(
  db: Database,
  userId: number,
  slots: number,
): Promise<number> {
  if (slots <= 0) return 0
  const awaySince = new Date(Date.now() - EXPIRED_PICK_COOLDOWN_DAYS * DAY_MS)
  const candidates = await db
    .select({
      id: recommendations.id,
      rg: recommendations.recommendedReleaseGroupId,
      title: recommendations.recommendedReleaseGroupTitle,
      artistName: artists.name,
      artistMbid: artists.mbid,
    })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(
      and(
        eq(recommendations.userId, userId),
        eq(recommendations.status, 'expired'),
        eq(recommendations.kind, 'album'),
        lt(recommendations.expiredAt, awaySince),
      ),
    )
    .orderBy(desc(recommendations.score))
    .limit(slots * 3)
  if (candidates.length === 0) return 0

  const rgs = candidates.map((c) => c.rg).filter((rg): rg is string => !!rg)
  const [live, blockedAlbums, blockedArtists, owned] = await Promise.all([
    rgs.length > 0
      ? db
          .select({ rg: recommendations.recommendedReleaseGroupId })
          .from(recommendations)
          .where(
            and(
              eq(recommendations.userId, userId),
              ne(recommendations.status, 'expired'),
              inArray(recommendations.recommendedReleaseGroupId, rgs),
            ),
          )
      : [],
    getBlockedAlbumKeys(db, userId),
    getBlockedMbids(db, userId),
    findOwnedAlbumsByName(
      db,
      candidates.map((c) => ({ id: String(c.id), artistName: c.artistName, title: c.title ?? '' })),
    ),
  ])
  const liveRgs = new Set(live.map((r) => r.rg))
  const ids = candidates
    .filter(
      (c) =>
        c.rg &&
        !liveRgs.has(c.rg) &&
        !blockedAlbums.has(c.rg) &&
        !(c.artistMbid && blockedArtists.has(c.artistMbid)) &&
        !owned.has(String(c.id)),
    )
    .slice(0, slots)
    .map((c) => c.id)
  if (ids.length === 0) return 0
  // A fresh createdAt restarts its expiry clock.
  await db
    .update(recommendations)
    .set({ status: 'pending', createdAt: new Date(), expiredAt: null })
    .where(inArray(recommendations.id, ids))
  return ids.length
}
