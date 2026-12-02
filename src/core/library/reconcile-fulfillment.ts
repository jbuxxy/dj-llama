import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { matchKeyFor } from '@/core/catalog/match'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import type { Database } from '@/db'
import { rejectRecommendation } from '@/db/queries/recommendations'
import {
  artists,
  libraryAlbums,
  libraryArtists,
  libraryTracks,
  recommendations,
  requests,
} from '@/db/schema'

export type FulfillmentReconciliationResult = {
  confirmedRequestIds: number[]
  confirmedRecommendationIds: number[]
  autoRejectedRecommendationIds: number[]
}

/**
 * Checks this user's pending/dispatched requests and added_to_lidarr
 * recommendations against library_artists/library_albums (already kept in
 * sync by the periodic/webhook-triggered library sync) and stamps
 * libraryConfirmedAt the moment a matching mbid shows up. Distinct from
 * `status`, which only ever reflected "Lidarr accepted the add" -- this is
 * "we asked for it, and it's actually here now," layered on top rather than
 * replacing the original status.
 *
 * Also auto-rejects still-*pending* recommendations that turn out to already
 * be owned (e.g. generated before this user's library synced, or the album
 * was added through some other path since) -- otherwise they sit in Discover
 * suggesting something the user already has, forever, since nothing else
 * ever re-checks a pending rec against the library after it's created.
 */
export async function reconcileFulfillment(
  db: Database,
  userId: number,
): Promise<FulfillmentReconciliationResult> {
  // library_artists/library_albums has userId=null rows for Lidarr (one
  // global instance for the whole install, not per-user) and a non-null
  // userId for Plex (per-user library scan) -- a request is fulfilled the
  // moment Lidarr has actually downloaded it, which can well precede Plex
  // ever rescanning and picking up the same mbid itself. Matching only this
  // user's own rows meant a Lidarr-confirmed download could never surface
  // here at all.
  // Matched by MusicBrainz id where both sides have one, otherwise by name
  // (artist) and artist + title (album) -- requests from Search and most
  // Plex artists have no MusicBrainz id.
  const [ownedArtists, ownedAlbums] = await Promise.all([
    db
      .select({ mbid: libraryArtists.mbid, name: libraryArtists.nameNormalized })
      .from(libraryArtists)
      .where(or(eq(libraryArtists.userId, userId), isNull(libraryArtists.userId))),
    db
      .select({
        mbid: libraryAlbums.albumMbid,
        title: libraryAlbums.titleNormalized,
        artist: libraryArtists.nameNormalized,
      })
      .from(libraryAlbums)
      .leftJoin(
        libraryArtists,
        and(
          eq(libraryArtists.source, libraryAlbums.source),
          eq(libraryArtists.sourceArtistId, libraryAlbums.sourceArtistId),
          sql`${libraryArtists.userId} IS NOT DISTINCT FROM ${libraryAlbums.userId}`,
        ),
      )
      .where(or(eq(libraryAlbums.userId, userId), isNull(libraryAlbums.userId))),
  ])
  const artistMbids = new Set(ownedArtists.map((r) => r.mbid).filter((m): m is string => !!m))
  const albumMbids = new Set(ownedAlbums.map((r) => r.mbid).filter((m): m is string => !!m))
  const artistNames = new Set(ownedArtists.map((r) => r.name))
  const albumKeys = new Set(
    ownedAlbums.filter((r) => r.artist).map((r) => `${r.artist}::${r.title}`),
  )
  const ownsArtist = (mbid: string | null | undefined, name: string) =>
    (!!mbid && artistMbids.has(mbid)) || artistNames.has(normalizeArtistName(name))
  const ownsAlbum = (mbid: string | null | undefined, artistName: string, title?: string | null) =>
    (!!mbid && albumMbids.has(mbid)) ||
    (!!title && albumKeys.has(`${normalizeArtistName(artistName)}::${normalizeAlbumTitle(title)}`))

  if (artistMbids.size === 0 && albumMbids.size === 0 && artistNames.size === 0) {
    return {
      confirmedRequestIds: [],
      confirmedRecommendationIds: [],
      autoRejectedRecommendationIds: [],
    }
  }

  // Includes 'failed', not just 'dispatched'/'pending': Lidarr's own add
  // flow does a synchronous, sequential full-catalog metadata + cover-art
  // refresh per artist before it responds to anything else (confirmed live
  // -- a burst of approvals left Lidarr's own /api/v1/artist unresponsive
  // for minutes while it churned through refreshes), which routinely
  // outlasts this app's client-side timeout. The add call gets aborted and
  // recorded as 'failed' while Lidarr keeps working in the background and
  // completes it anyway moments later -- without 'failed' here, a request
  // that actually succeeded stays mislabeled "failed" forever, since
  // nothing else ever re-checks a failed request against the library.
  const pendingRequests = await db
    .select()
    .from(requests)
    .where(
      and(
        eq(requests.requestedByUserId, userId),
        or(
          eq(requests.status, 'dispatched'),
          eq(requests.status, 'pending'),
          eq(requests.status, 'failed'),
          // A rejected request whose album turned up anyway (someone else
          // requested it, or it was added by hand) is still in the library --
          // it belongs under Added to Library like any other. Its status
          // stays 'rejected'; only libraryConfirmedAt is set.
          eq(requests.status, 'rejected'),
        ),
        isNull(requests.libraryConfirmedAt),
      ),
    )

  // Songs: a file in the music folder with the same ISRC or artist + title.
  const songKeys = pendingRequests
    .filter((r) => r.kind === 'track' && r.trackTitle)
    .map((r) => matchKeyFor(r.artistName, r.trackTitle as string))
  const ownedSongs = new Set(
    songKeys.length > 0
      ? (
          await db
            .select({ key: libraryTracks.matchKey })
            .from(libraryTracks)
            .where(inArray(libraryTracks.matchKey, songKeys))
        ).map((r) => r.key)
      : [],
  )

  const confirmed = pendingRequests.filter((r) =>
    r.kind === 'album'
      ? ownsAlbum(r.releaseGroupMbid, r.artistName, r.albumTitle)
      : r.kind === 'track'
        ? !!r.trackTitle && ownedSongs.has(matchKeyFor(r.artistName, r.trackTitle))
        : r.kind === 'artist'
          ? ownsArtist(r.artistMbid, r.artistName)
          : false,
  )
  const confirmedRequestIds = confirmed.map((r) => r.id)

  if (confirmedRequestIds.length > 0) {
    await db
      .update(requests)
      .set({ libraryConfirmedAt: new Date() })
      .where(inArray(requests.id, confirmedRequestIds))
  }

  // A 'failed' request that turns out to already be in the library didn't
  // actually fail -- Lidarr just finished after this app's client gave up.
  // Correct the status too, not just libraryConfirmedAt, so it stops
  // showing as a failure (with a stale error message and a "Retry" button
  // that would only re-do already-finished work) once it's confirmed done.
  const misreportedFailedIds = confirmed.filter((r) => r.status === 'failed').map((r) => r.id)
  if (misreportedFailedIds.length > 0) {
    await db
      .update(requests)
      .set({ status: 'dispatched' })
      .where(inArray(requests.id, misreportedFailedIds))
  }

  const pendingRecs = await db
    .select({
      id: recommendations.id,
      artistMbid: artists.mbid,
      artistName: artists.name,
      recommendedReleaseGroupId: recommendations.recommendedReleaseGroupId,
      recommendedTitle: recommendations.recommendedReleaseGroupTitle,
    })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(
      and(
        eq(recommendations.userId, userId),
        eq(recommendations.status, 'added_to_lidarr'),
        isNull(recommendations.libraryConfirmedAt),
      ),
    )

  const confirmedRecommendationIds = pendingRecs
    .filter((r) =>
      r.recommendedReleaseGroupId
        ? ownsAlbum(r.recommendedReleaseGroupId, r.artistName, r.recommendedTitle)
        : ownsArtist(r.artistMbid, r.artistName),
    )
    .map((r) => r.id)

  if (confirmedRecommendationIds.length > 0) {
    await db
      .update(recommendations)
      .set({ libraryConfirmedAt: new Date() })
      .where(inArray(recommendations.id, confirmedRecommendationIds))
  }

  const stillPendingRecs = await db
    .select({
      id: recommendations.id,
      artistMbid: artists.mbid,
      artistName: artists.name,
      recommendedReleaseGroupId: recommendations.recommendedReleaseGroupId,
      recommendedTitle: recommendations.recommendedReleaseGroupTitle,
    })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(and(eq(recommendations.userId, userId), eq(recommendations.status, 'pending')))

  const autoRejectIds = stillPendingRecs
    .filter((r) =>
      r.recommendedReleaseGroupId
        ? ownsAlbum(r.recommendedReleaseGroupId, r.artistName, r.recommendedTitle)
        : ownsArtist(r.artistMbid, r.artistName),
    )
    .map((r) => r.id)

  const autoRejectedRecommendationIds: number[] = []
  for (const recommendationId of autoRejectIds) {
    const rejected = await rejectRecommendation(db, {
      recommendationId,
      userId,
      reason: 'already_own',
      reasonText: null,
      permanent: false,
    })
    if (rejected !== null) autoRejectedRecommendationIds.push(recommendationId)
  }

  return { confirmedRequestIds, confirmedRecommendationIds, autoRejectedRecommendationIds }
}
