import { type AnyColumn, and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import type { BrowseAlbum, BrowseArtist } from '@/core/catalog/browse'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { artists, followedArtists, recommendations, requests } from '@/db/schema'

// Older rows name albums and artists by MusicBrainz id: album requests,
// Discover album picks, follows, and artists. This moves them onto music
// catalog ids ("apple:123"), looked up by name -- no MusicBrainz calls -- so
// the downloader and the pages can work from DJ Llama's own ids. A bounded
// batch per run; every row looked at is stamped, so a row the catalog doesn't
// list is not retried forever (it keeps working by name).

export type CatalogLookups = {
  findAlbum: (artistName: string, title: string) => Promise<BrowseAlbum | null>
  findArtistByName: (name: string) => Promise<BrowseArtist | null>
  /**
   * True while the main catalog (Apple Music) is sitting out a rate limit:
   * the run stops, and a miss then isn't trusted (fallbacks list less).
   */
  paused?: () => boolean
}

export type CatalogIdsResult = {
  requests: number
  recommendations: number
  follows: number
  artists: number
  looked: number
}

const notCatalogId = (column: AnyColumn) =>
  sql`${column} NOT LIKE 'apple:%' AND ${column} NOT LIKE 'deezer:%'`

export async function convertCatalogIds(
  db: Database,
  lookups: CatalogLookups,
  limit = 40,
): Promise<CatalogIdsResult> {
  const result: CatalogIdsResult = {
    requests: 0,
    recommendations: 0,
    follows: 0,
    artists: 0,
    looked: 0,
  }
  // Stop as soon as the catalog is rate-limited; the rest waits for the next run.
  const budget = () => (lookups.paused?.() ? 0 : limit - result.looked)
  const now = new Date()

  // Album requests made before catalog ids.
  const reqs = await db
    .select({
      id: requests.id,
      artistName: requests.artistName,
      albumTitle: requests.albumTitle,
      coverUrl: requests.coverUrl,
    })
    .from(requests)
    .where(
      and(
        eq(requests.kind, 'album'),
        isNull(requests.catalogAlbumId),
        isNotNull(requests.releaseGroupMbid),
        isNotNull(requests.albumTitle),
        isNull(requests.catalogCheckedAt),
      ),
    )
    .limit(budget())
  for (const r of reqs) {
    if (lookups.paused?.()) break
    result.looked++
    const album = await lookup(
      () => lookups.findAlbum(r.artistName, r.albumTitle ?? ''),
      lookups.paused,
    )
    if (album === undefined) continue
    await db
      .update(requests)
      .set(
        album
          ? {
              catalogAlbumId: album.id,
              releaseGroupMbid: null,
              coverUrl: r.coverUrl ?? album.coverUrl ?? null,
              catalogCheckedAt: now,
            }
          : { catalogCheckedAt: now },
      )
      .where(eq(requests.id, r.id))
    if (album) result.requests++
  }

  // Discover album picks that still name a MusicBrainz release group.
  if (budget() > 0) {
    const recs = await db
      .select({
        id: recommendations.id,
        title: recommendations.recommendedReleaseGroupTitle,
        cover: recommendations.recommendedCoverUrl,
        artistName: artists.name,
      })
      .from(recommendations)
      .innerJoin(artists, eq(recommendations.artistId, artists.id))
      .where(
        and(
          eq(recommendations.kind, 'album'),
          isNotNull(recommendations.recommendedReleaseGroupId),
          notCatalogId(recommendations.recommendedReleaseGroupId),
          isNotNull(recommendations.recommendedReleaseGroupTitle),
          isNull(recommendations.catalogCheckedAt),
        ),
      )
      .limit(budget())
    for (const r of recs) {
      if (lookups.paused?.()) break
      result.looked++
      const album = await lookup(
        () => lookups.findAlbum(r.artistName, r.title ?? ''),
        lookups.paused,
      )
      if (album === undefined) continue
      await db
        .update(recommendations)
        .set(
          album
            ? {
                recommendedReleaseGroupId: album.id,
                recommendedCoverUrl: r.cover ?? album.coverUrl ?? null,
                catalogCheckedAt: now,
              }
            : { catalogCheckedAt: now },
        )
        .where(eq(recommendations.id, r.id))
      if (album) result.recommendations++
    }
  }

  // Follows keyed by MusicBrainz id or by name.
  if (budget() > 0) {
    const follows = await db
      .select({ id: followedArtists.id, name: followedArtists.artistName })
      .from(followedArtists)
      .where(and(notCatalogId(followedArtists.artistKey), isNull(followedArtists.catalogCheckedAt)))
      .limit(budget())
    for (const f of follows) {
      if (lookups.paused?.()) break
      result.looked++
      const found = await lookup(() => lookups.findArtistByName(f.name), lookups.paused)
      if (found === undefined) continue
      if (found) {
        const [taken] = await db
          .select({ id: followedArtists.id })
          .from(followedArtists)
          .where(eq(followedArtists.artistKey, found.id))
          .limit(1)
        if (taken) {
          // Already followed under its catalog id: this row is a duplicate.
          await db.delete(followedArtists).where(eq(followedArtists.id, f.id))
          continue
        }
      }
      await db
        .update(followedArtists)
        .set(found ? { artistKey: found.id, catalogCheckedAt: now } : { catalogCheckedAt: now })
        .where(eq(followedArtists.id, f.id))
      if (found) result.follows++
    }
  }

  // Artists without a catalog id yet.
  if (budget() > 0) {
    const rows = await db
      .select({ id: artists.id, name: artists.name })
      .from(artists)
      .where(and(isNull(artists.catalogArtistId), isNull(artists.catalogCheckedAt)))
      .limit(budget())
    for (const a of rows) {
      if (lookups.paused?.()) break
      result.looked++
      const found = await lookup(() => lookups.findArtistByName(a.name), lookups.paused)
      if (found === undefined) continue
      await db
        .update(artists)
        .set(
          found ? { catalogArtistId: found.id, catalogCheckedAt: now } : { catalogCheckedAt: now },
        )
        .where(eq(artists.id, a.id))
      if (found) result.artists++
    }
  }

  return result
}

/**
 * null = the catalog doesn't list it; undefined = the lookup failed or the
 * catalog was rate-limited during it (try again next run).
 */
async function lookup<T>(
  fn: () => Promise<T | null>,
  paused?: () => boolean,
): Promise<T | null | undefined> {
  try {
    const found = await fn()
    return found === null && paused?.() ? undefined : found
  } catch (err) {
    console.warn('[catalog-ids] lookup failed:', errMsg(err))
    return undefined
  }
}
