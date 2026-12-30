import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { realMbid } from '@/core/catalog/artist-id'
import {
  type BrowseAlbum,
  findAlbum,
  findArtistByName,
  getBestOf,
  getAlbum as getCatalogAlbum,
  getArtist as getCatalogArtist,
  parseCatalogId,
  searchCatalog,
  searchSongs,
} from '@/core/catalog/browse'
import { matchKeyFor } from '@/core/catalog/match'
import { decryptChannelSecrets } from '@/core/crypto'
import { normalizeAlbumTitle } from '@/core/library/normalize'
import { dispatch, logDispatchFailures } from '@/core/notifications/registry'
import type { WebhookPayload } from '@/core/notifications/types'
import { realtimeBroker } from '@/core/realtime/broker'
import { dispatchToTargets, isTargetSuccess } from '@/core/targets/dispatch'
import { OWNED_BUT_MISSING } from '@/core/targets/downloader'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { findOwnedTrack } from '@/db/queries/downloads'
import { findOwnedAlbumsByName } from '@/db/queries/library-ownership'
import {
  createRequest,
  dismissAllRequests,
  dismissRequest,
  findOpenRequest,
  getRequestById,
  listFailedOpenRequests,
  listPendingRequests,
  listRequestedItems,
  listRequestsForUser,
  listStrandedRequests,
  type RequestStatus,
  resolvePendingRequest,
  resolveRequest,
} from '@/db/queries/requests'
import type { UserPublic } from '@/db/queries/users'
import {
  artists,
  libraryAlbums,
  libraryArtists,
  mergePreferences,
  playlistMissingTracks,
  playlists,
  recommendations,
  requests,
} from '@/db/schema'
import type { AppDependencies } from '@/server'
import { buildAddOptions } from '@/server/helpers/add-options'
import { notAuthenticated } from '@/server/helpers/auth-problems'
import { apiError } from '@/server/helpers/problem'
import { requireAdmin, requireUser } from '@/server/helpers/require-user'
import {
  createRequestSchema,
  listRequestsQuerySchema,
  rejectRequestSchema,
  requestIdParamSchema,
  searchRequestQuerySchema,
} from '@/server/schemas/requests'
import { zJson, zParam, zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

type RequestRow = NonNullable<Awaited<ReturnType<typeof getRequestById>>>

// Broader "you already have this" check for the request-dedup paths (album
// search, album detail, request creation, pending-queue sweep) -- unlike
// an exact-mbid check, this isn't limited to an exact release-group mbid
// match. Two real gaps showed up in practice: (1) MusicBrainz frequently
// splits one real studio album into multiple release-groups (e.g. the title
// track's own "single" release group vs the actual album, both titled
// identically), so an exact-mbid check alone misses a genuine duplicate
// (confirmed live: Bruno Mars' "24K Magic" was already synced under a
// different release-group id than the one this endpoint's caller had
// resolved). (2) Plex-synced albums
// often have no mbid at all (Plex doesn't tag one), so they're invisible to
// any mbid-only check regardless of source. This adds a same-artist +
// normalized-title fallback across both synced sources.
export async function findAlreadyOwnedAlbums(
  db: Database,
  candidates: Array<{ releaseGroupMbid: string; artistMbid?: string; albumTitle: string }>,
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set()

  const mbidRows = await db
    .select({ albumMbid: libraryAlbums.albumMbid })
    .from(libraryAlbums)
    .where(
      inArray(
        libraryAlbums.albumMbid,
        candidates.map((c) => c.releaseGroupMbid),
      ),
    )
  const owned = new Set(mbidRows.map((r) => r.albumMbid).filter((m): m is string => !!m))

  const artistMbids = [
    ...new Set(candidates.map((c) => c.artistMbid).filter((m): m is string => !!m)),
  ]
  if (artistMbids.length > 0) {
    const artistRows = await db
      .select({
        artistMbid: libraryAlbums.artistMbid,
        titleNormalized: libraryAlbums.titleNormalized,
      })
      .from(libraryAlbums)
      .where(inArray(libraryAlbums.artistMbid, artistMbids))

    const titlesByArtist = new Map<string, Set<string>>()
    for (const row of artistRows) {
      if (!row.artistMbid) continue
      const set = titlesByArtist.get(row.artistMbid) ?? new Set<string>()
      set.add(row.titleNormalized)
      titlesByArtist.set(row.artistMbid, set)
    }

    for (const c of candidates) {
      if (owned.has(c.releaseGroupMbid) || !c.artistMbid) continue
      if (titlesByArtist.get(c.artistMbid)?.has(normalizeAlbumTitle(c.albumTitle))) {
        owned.add(c.releaseGroupMbid)
      }
    }
  }

  return owned
}

const isMbid = (v: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

/** A name for an artist id (DJ Llama key or MusicBrainz id), from what DJ Llama already knows. */
async function artistNameForMbid(db: Database, mbid: string): Promise<string | null> {
  const [known] = await db
    .select({ name: artists.name })
    .from(artists)
    .where(or(eq(artists.artistKey, mbid), eq(artists.musicbrainzId, mbid)))
    .limit(1)
  if (known) return known.name
  const [owned] = await db
    .select({ name: libraryArtists.name })
    .from(libraryArtists)
    .where(eq(libraryArtists.mbid, mbid))
    .limit(1)
  return owned?.name ?? null
}

/** Artist and title for an older album id, from the pick or request that named it. */
async function albumNamedBy(
  db: Database,
  id: string,
): Promise<{ artistName: string; title: string } | null> {
  const [pick] = await db
    .select({ artistName: artists.name, title: recommendations.recommendedReleaseGroupTitle })
    .from(recommendations)
    .innerJoin(artists, eq(recommendations.artistId, artists.id))
    .where(eq(recommendations.recommendedReleaseGroupId, id))
    .limit(1)
  if (pick?.title) return { artistName: pick.artistName, title: pick.title }
  const [req] = await db
    .select({ artistName: requests.artistName, title: requests.albumTitle })
    .from(requests)
    .where(eq(requests.releaseGroupMbid, id))
    .limit(1)
  return req?.title ? { artistName: req.artistName, title: req.title } : null
}

const BEST_OF_SHOWN = 5
const TOP_SONGS_SHOWN = 20

/**
 * The catalog artist behind an artist page's id: a catalog id as it is, or
 * "name:<artist>" from the Library (artists without any id) and MusicBrainz
 * ids, found by name. Null when the catalog doesn't have them.
 */
async function catalogArtistId(db: Database, id: string): Promise<string | 'invalid' | null> {
  if (parseCatalogId(id)) return id
  const byName = id.startsWith('name:') ? decodeURIComponent(id.slice(5)) : null
  if (!byName && !isMbid(id)) return 'invalid'
  const name = byName ?? (await artistNameForMbid(db, id))
  return name ? ((await findArtistByName(name).catch(() => null))?.id ?? null) : null
}

export { findOwnedAlbumsByName }

/** Dispatch a request to every enabled target that supports its kind, mirroring recommendation approval. */
async function dispatchRequest(
  deps: AppDependencies,
  request: RequestRow,
  requesterId: number,
): Promise<{ status: RequestStatus; targetActions: Record<string, unknown> }> {
  if (request.kind === 'track') return dispatchSongRequest(deps, request)
  const targets = await deps.getEnabledTargetsForUser(requesterId)

  // A whole discography takes the artist's studio albums and EPs from Apple
  // Music ('all'); 'new' / 'new_ask' follow the artist for new releases.
  const follow =
    request.kind === 'artist' &&
    (request.monitorOption === 'new' || request.monitorOption === 'new_ask')
  const addOptions = await buildAddOptions(
    deps,
    requesterId,
    { mbid: request.artistMbid, name: request.artistName },
    {
      monitorOption:
        request.kind === 'artist'
          ? follow
            ? (request.monitorOption as 'new' | 'new_ask')
            : 'all'
          : undefined,
    },
  )
  addOptions.requestId = request.id

  const isAlbum = request.kind === 'album' && !!(request.releaseGroupMbid || request.catalogAlbumId)
  const result = await dispatchToTargets(
    isAlbum
      ? {
          kind: 'album',
          artistMbid: request.artistMbid,
          artistName: request.artistName,
          releaseGroupMbid: request.releaseGroupMbid ?? '',
          catalogAlbumId: request.catalogAlbumId ?? undefined,
          title: request.albumTitle ?? undefined,
        }
      : {
          kind: 'artist',
          mbid: request.artistMbid,
          name: request.artistName,
          catalogId: request.catalogArtistId ?? undefined,
        },
    targets,
    addOptions,
    { jobRecorder: deps.jobRecorder, userId: requesterId },
  )

  const anySuccess = Object.values(result.targetActions).some(isTargetSuccess)
  return { status: anySuccess ? 'dispatched' : 'failed', targetActions: result.targetActions }
}

/** A song from Search: the downloader fetches the album it first appeared on (or the single). */
async function dispatchSongRequest(
  deps: AppDependencies,
  request: RequestRow,
): Promise<{ status: RequestStatus; targetActions: Record<string, unknown> }> {
  const svc = deps.downloaderService
  if (!svc || !(await svc.isEnabled())) {
    return {
      status: 'failed',
      targetActions: { 'downloader-builtin': { status: 'failed', error: 'The downloader is off' } },
    }
  }
  try {
    const res = await svc.downloader.planMissingSong({
      artistName: request.artistName,
      title: request.trackTitle ?? '',
      durationMs: request.durationMs ?? undefined,
      requestId: request.id,
    })
    return {
      status: 'dispatched',
      targetActions: {
        [svc.target.id]: {
          status: res.outcome === 'owned' ? 'added' : 'queued',
          externalId: res.downloadId,
          ...(res.outcome === 'owned'
            ? { warning: res.missing ? OWNED_BUT_MISSING : 'Already in your library' }
            : {}),
        },
      },
    }
  } catch (err) {
    return {
      status: 'failed',
      targetActions: { [svc.target.id]: { status: 'failed', error: errMsg(err) } },
    }
  }
}

/**
 * Stop the downloads behind an Open Requests dismiss. Only called for
 * requests that are NOT yet library-confirmed (see the dismiss route below),
 * so this never touches something the user already has. Files already
 * downloaded stay. Actions from engines no longer in use (older requests
 * sent to Lidarr) have nothing left to cancel and are skipped.
 */
async function cancelRequestInTargets(
  deps: AppDependencies,
  request: RequestRow,
  requesterId: number,
): Promise<{ success: boolean; error?: string }> {
  const entries = Object.entries(
    (request.targetActions ?? {}) as Record<
      string,
      { status?: string; externalId?: number | string }
    >,
  ).filter(([, action]) => isTargetSuccess(action))
  if (entries.length === 0) return { success: true }

  const targets = await deps.getEnabledTargetsForUser(requesterId)
  for (const [targetKey, action] of entries) {
    const target = targets.find((t) => t.id === targetKey)
    if (!target || action.externalId == null) continue
    const result =
      request.kind === 'artist'
        ? await target.cancelArtist?.(action.externalId, { requestId: request.id })
        : await target.cancelAlbum?.(action.externalId, { requestId: request.id })
    if (result && !result.success) {
      return { success: false, error: result.error ?? 'Cancel failed' }
    }
  }
  return { success: true }
}

function requestSubjectTitle(request: RequestRow): string {
  if (request.kind === 'track' && request.trackTitle) {
    return `${request.artistName} — ${request.trackTitle}`
  }
  if (request.kind === 'album' && request.albumTitle) {
    return `${request.artistName} — ${request.albumTitle}`
  }
  if (request.kind === 'playlist') return `missing songs for the playlist ${request.artistName}`
  if (request.kind === 'artist') {
    return request.monitorOption === 'new' || request.monitorOption === 'new_ask'
      ? `new releases from ${request.artistName}`
      : `${request.artistName}'s whole discography`
  }
  return request.artistName
}

type Requester = Pick<UserPublic, 'id' | 'username' | 'isAdmin' | 'isOwner' | 'autoApproveRequests'>

/** Admins, the owner and users an admin marked Auto-Approve get albums without a review step. */
export function skipsApproval(user: Partial<Requester> | null | undefined): boolean {
  return (
    !!user && (user.isAdmin === true || user.isOwner === true || user.autoApproveRequests === true)
  )
}

export const isAdminUser = (user: Partial<Requester> | null | undefined): boolean =>
  !!user && (user.isAdmin === true || user.isOwner === true)

export type SubmitRequestInput = {
  kind: 'artist' | 'album' | 'track'
  /** '' when the artist came from the catalog (catalogArtistId names it). */
  artistMbid: string
  artistName: string
  catalogArtistId?: string
  releaseGroupMbid?: string
  catalogAlbumId?: string
  albumTitle?: string
  trackTitle?: string
  isrc?: string
  durationMs?: number
  coverUrl?: string
  /** kind = 'artist' only: whole discography ('all', default) or a follow ('new' / 'new_ask'). */
  monitorOption?: 'all' | 'new' | 'new_ask'
}

/**
 * The one way anything asks for music, whoever asks (search, artist page,
 * Discover approvals, auto-request):
 *  - an album from a trusted user (admin, owner, Auto-Approve) is fetched
 *    right away; from anyone else it waits for an admin;
 *  - a whole discography or a follow always waits for an admin, unless the
 *    admin started it themselves and confirmed it (confirmed: true).
 * Asking again for something already open returns that request.
 */
export async function submitRequest(
  deps: AppDependencies,
  requester: Requester,
  input: SubmitRequestInput,
  opts: { confirmed?: boolean } = {},
): Promise<RequestRow & { reused?: boolean }> {
  const existing = await findOpenRequest(deps.db, requester.id, input)
  if (existing) return { ...existing, reused: true }

  const created = await createRequest(deps.db, {
    requestedByUserId: requester.id,
    kind: input.kind,
    artistMbid: input.artistMbid,
    artistName: input.artistName,
    catalogArtistId: input.catalogArtistId,
    releaseGroupMbid: input.kind === 'album' ? input.releaseGroupMbid : undefined,
    catalogAlbumId: input.kind === 'album' ? input.catalogAlbumId : undefined,
    albumTitle: input.kind === 'artist' ? undefined : input.albumTitle,
    trackTitle: input.kind === 'track' ? input.trackTitle : undefined,
    isrc: input.kind === 'track' ? input.isrc : undefined,
    durationMs: input.kind === 'track' ? input.durationMs : undefined,
    coverUrl: input.coverUrl,
    monitorOption: input.kind === 'artist' ? (input.monitorOption ?? 'all') : undefined,
  })

  // Albums and songs: trusted users skip approval. Discographies/follows: see above.
  const autoDispatches =
    input.kind !== 'artist'
      ? skipsApproval(requester)
      : isAdminUser(requester) && opts.confirmed === true
  if (!autoDispatches) {
    void notifyRequestEvent(deps, 'request_pending_approval', created, requester.username)
    return created
  }

  const { status, targetActions } = await dispatchRequest(deps, created, requester.id)
  await resolveRequest(deps.db, created.id, {
    status,
    decidedByUserId: requester.id,
    targetActions,
  })
  void notifyRequestEvent(deps, 'request_auto_approved', created, requester.username, status)
  return { ...created, status, targetActions }
}

// Fire-and-forget, admin-facing only (mirrors the pipeline's batch_complete
// dispatch in orchestrator.ts). Both events here are things an admin wants to
// know about, not the requester -- notifying the requester themselves is a
// separate, not-yet-built per-user notification feature.
async function notifyRequestEvent(
  deps: AppDependencies,
  event: 'request_pending_approval' | 'request_auto_approved',
  request: RequestRow,
  requesterName: string,
  dispatchStatus?: RequestStatus,
): Promise<void> {
  const settings = await deps.getSettings()
  const prefs = mergePreferences(settings?.preferences)
  const channels = decryptChannelSecrets(prefs.channels ?? [])
  if (channels.length === 0) return

  const subjectTitle = requestSubjectTitle(request)
  const imageUrl = request.coverUrl ?? undefined
  const timestamp = new Date().toISOString()
  const status: 'dispatched' | 'failed' = dispatchStatus === 'dispatched' ? 'dispatched' : 'failed'

  const payload: WebhookPayload =
    event === 'request_pending_approval'
      ? {
          event,
          requestId: request.id,
          requesterName,
          subjectTitle,
          imageUrl,
          message: `${requesterName} requested ${subjectTitle} — pending approval.`,
          timestamp,
        }
      : {
          event,
          requestId: request.id,
          requesterName,
          subjectTitle,
          imageUrl,
          status,
          message:
            status === 'failed'
              ? `${requesterName}’s request for ${subjectTitle} was auto-approved but dispatch failed.`
              : `${requesterName}’s request for ${subjectTitle} was auto-approved.`,
          timestamp,
        }

  dispatch(channels, event, payload)
    .then(logDispatchFailures)
    .catch((err) => console.error('Notification dispatch failed:', err))
}

/**
 * A Discover pick a member approved waits on its request (see the
 * 'approval-queue' marker in routes/recommendations.ts); once an admin
 * decides, the pick shows what happened instead of "waiting".
 */
async function settleWaitingRecommendation(
  db: Database,
  requestId: number,
  outcome: { status: RequestStatus; targetActions?: Record<string, unknown> },
): Promise<void> {
  const recStatus =
    outcome.status === 'dispatched'
      ? 'added'
      : outcome.status === 'failed'
        ? 'add_failed'
        : 'approved'
  await db.execute(sql`
    UPDATE recommendations
    SET status = ${recStatus},
        target_actions = ${JSON.stringify(outcome.status === 'rejected' ? {} : (outcome.targetActions ?? {}))}::jsonb
    WHERE status = 'approved'
      AND target_actions->'approval-queue'->>'requestId' = ${String(requestId)}
  `)
}

export function requestRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()

  // Search & Request: Apple Music's catalog (Deezer when Apple has nothing).
  // Ids are catalog ids ("apple:123"); "In Library" is matched by artist
  // and album name against everything synced.
  router.get('/api/v1/requests/search', zQuery(searchRequestQuerySchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const { q } = c.req.valid('query')
    let found: Awaited<ReturnType<typeof searchCatalog>>
    try {
      found = await searchCatalog(q)
    } catch (err) {
      console.warn('[requests] catalog search failed:', errMsg(err))
      return apiError(c, 502, 'Search is unavailable right now -- try again in a moment.')
    }
    const owned = await findOwnedAlbumsByName(deps.db, found.albums)
    return c.json({
      albums: found.albums.map((a) => ({
        kind: 'album' as const,
        albumId: a.id,
        artistId: a.artistId,
        artistName: a.artistName,
        albumTitle: a.title,
        releaseKind: a.kind,
        releaseDate: a.releaseDate,
        coverUrl: a.coverUrl,
        alreadyOwned: owned.has(a.id),
      })),
      artists: found.artists.slice(0, 20).map((a) => ({
        kind: 'artist' as const,
        artistId: a.id,
        artistName: a.name,
        genres: a.genres,
        coverUrl: a.imageUrl,
      })),
    })
  })

  // Song search. Requesting a song fetches the album it first appeared on
  // (or the single), decided at download time -- so results needn't pick an
  // album here.
  router.get('/api/v1/requests/search-tracks', zQuery(searchRequestQuerySchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const { q } = c.req.valid('query')
    let songs: Awaited<ReturnType<typeof searchSongs>>
    try {
      songs = await searchSongs(q)
    } catch (err) {
      console.warn('[requests] song search failed:', errMsg(err))
      return apiError(c, 502, 'Search is unavailable right now -- try again in a moment.')
    }
    // One row per song: the same recording turns up on singles and compilations.
    const seen = new Set<string>()
    const unique = songs.filter((t) => {
      const key = t.isrc ?? `${normalize(t.artistName)}::${normalize(t.title)}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const tracks = await Promise.all(
      unique.map(async (t) => ({
        trackId: t.id,
        trackName: t.title,
        artistName: t.artistName,
        isrc: t.isrc,
        durationMs: t.durationMs,
        albumTitle: t.album?.title,
        coverUrl: t.album?.coverUrl,
        releaseDate: t.album?.releaseDate,
        inLibrary: !!(await findOwnedTrack(deps.db, {
          isrc: t.isrc,
          matchKey: matchKeyFor(t.artistName, t.title),
          durationMs: t.durationMs,
        }).catch(() => null)),
      })),
    )
    return c.json({ tracks })
  })

  // Artist page: who they are and every release, newest first. Takes a
  // catalog id, or a MusicBrainz id from places keyed that way (Discover
  // picks, the library) -- those are found in the catalog by name.
  router.get('/api/v1/requests/artist/:id', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const id = c.req.param('id')
    const catalogId = await catalogArtistId(deps.db, id)
    if (catalogId === 'invalid') return apiError(c, 400, 'Unknown artist id')
    const found = catalogId ? await getCatalogArtist(catalogId).catch(() => null) : null
    if (!found) return apiError(c, 404, 'Artist not found')
    const owned = await findOwnedAlbumsByName(deps.db, found.albums)
    return c.json({
      artistId: found.artist.id,
      artistMbid: isMbid(id) ? realMbid(id) : undefined,
      artistName: found.artist.name,
      genres: found.artist.genres,
      coverUrl: found.artist.imageUrl,
      albums: found.albums.map((a) => ({
        albumId: a.id,
        title: a.title,
        kind: a.kind,
        releaseDate: a.releaseDate,
        coverUrl: a.coverUrl,
        trackCount: a.trackCount,
        owned: owned.has(a.id),
      })),
    })
  })

  // The artist page's best-of: their best-of albums, judged by how many of
  // their popular songs each has, or those songs when there is no such album.
  router.get('/api/v1/requests/artist/:id/best-of', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const catalogId = await catalogArtistId(deps.db, c.req.param('id'))
    if (catalogId === 'invalid') return apiError(c, 400, 'Unknown artist id')
    let found: Awaited<ReturnType<typeof getBestOf>>
    try {
      found = catalogId ? await getBestOf(catalogId) : null
    } catch (err) {
      console.warn('[requests] best-of lookup failed:', errMsg(err))
      return apiError(c, 502, 'Best-of albums are unavailable right now. Try again in a moment.')
    }
    if (!found) return apiError(c, 404, 'Artist not found')
    const picks = found.albums.slice(0, BEST_OF_SHOWN)
    const owned = await findOwnedAlbumsByName(
      deps.db,
      [...picks, ...(found.seasonal ? [found.seasonal] : [])].map((p) => p.album),
    )
    const view = (album: BrowseAlbum) => ({
      albumId: album.id,
      title: album.title,
      releaseDate: album.releaseDate,
      coverUrl: album.coverUrl,
      owned: owned.has(album.id),
    })
    const topSongs = picks.length > 0 ? [] : found.topSongs.slice(0, TOP_SONGS_SHOWN)
    return c.json({
      albums: picks.map(({ album, ...facts }) => ({ ...view(album), ...facts })),
      // Around the holidays only.
      seasonal: found.seasonal
        ? { ...view(found.seasonal.album), songs: found.seasonal.songs }
        : null,
      topSongs: await Promise.all(
        topSongs.map(async (t) => ({
          trackId: t.id,
          title: t.title,
          artistName: t.artistName,
          albumTitle: t.album?.title,
          coverUrl: t.album?.coverUrl,
          isrc: t.isrc,
          durationMs: t.durationMs,
          owned: !!(await findOwnedTrack(deps.db, {
            isrc: t.isrc,
            matchKey: matchKeyFor(t.artistName, t.title),
            durationMs: t.durationMs,
          })),
        })),
      ),
    })
  })

  // Album page: cover, tracklist, and whether it's already owned.
  router.get('/api/v1/requests/album/:id', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const id = c.req.param('id')
    let catalogId = parseCatalogId(id) ? id : null
    if (!catalogId) {
      if (!isMbid(id)) return apiError(c, 400, 'Unknown album id')
      // An older album id (a MusicBrainz release group): the pick or request
      // that named it gives artist and title, then the same album in the catalog.
      const named = await albumNamedBy(deps.db, id)
      catalogId = named
        ? ((await findAlbum(named.artistName, named.title).catch(() => null))?.id ?? null)
        : null
    }
    const found = catalogId ? await getCatalogAlbum(catalogId).catch(() => null) : null
    if (!found) return apiError(c, 404, 'Album not found')
    const owned = await findOwnedAlbumsByName(deps.db, [found.album])
    return c.json({
      albumId: found.album.id,
      releaseGroupMbid: isMbid(id) ? id : undefined,
      albumTitle: found.album.title,
      artistId: found.album.artistId,
      artistName: found.album.artistName,
      releaseKind: found.album.kind,
      releaseDate: found.album.releaseDate,
      coverUrl: found.album.coverUrl,
      alreadyOwned: owned.has(found.album.id),
      tracks: found.tracks.map((t) => ({
        title: t.title,
        position: t.trackNumber,
        disc: t.discNumber,
        lengthMs: t.durationMs,
      })),
    })
  })

  // Who waits for approval is decided in submitRequest: albums from trusted
  // users go straight out, whole discographies and follows always need an
  // admin's explicit, confirmed OK.
  router.post('/api/v1/requests', zJson(createRequestSchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response

    const requester = await deps.getUserById(auth.userId)
    if (!requester) return notAuthenticated(c)

    const body = c.req.valid('json')

    // Guard here as well as in the UI's "In Library" badge: a stale page
    // shouldn't be able to request something already owned.
    if (body.kind === 'album' && body.albumTitle) {
      const id = body.albumId ?? body.releaseGroupMbid ?? ''
      const owned = await findOwnedAlbumsByName(deps.db, [
        { id, artistName: body.artistName, title: body.albumTitle },
      ])
      if (owned.has(id)) return apiError(c, 409, 'This album is already in your library')
    }

    const created = await submitRequest(
      deps,
      requester,
      {
        kind: body.kind,
        artistMbid: body.artistMbid ?? '',
        artistName: body.artistName,
        catalogArtistId: body.artistId,
        releaseGroupMbid: body.releaseGroupMbid,
        catalogAlbumId: body.albumId,
        albumTitle: body.albumTitle,
        trackTitle: body.trackTitle,
        isrc: body.isrc,
        durationMs: body.durationMs,
        coverUrl: body.coverUrl,
        monitorOption: body.monitorOption,
      },
      { confirmed: body.confirmed },
    )
    return c.json(created, created.reused ? 200 : 201)
  })

  // Users with a "Retry failed" run in progress (see the retry-failed route
  // below) -- reported on the list response so the button can keep showing
  // progress for the minutes a throttled retry takes.
  const retryingUsers = new Set<number>()

  router.get('/api/v1/requests', zQuery(listRequestsQuerySchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const { limit, offset, libraryStatus } = c.req.valid('query')
    const result = await listRequestsForUser(deps.db, auth.userId, {
      limit,
      offset,
      excludeDismissed: true,
      libraryStatus,
    })
    return c.json({ ...result, retryingFailed: retryingUsers.has(auth.userId) })
  })

  // What the caller already asked for: drives the state of Request buttons.
  router.get('/api/v1/requests/requested', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    return c.json({ items: await listRequestedItems(deps.db, auth.userId) })
  })

  // Pure personal-visibility action: hides the row from this user's My
  // Requests list without touching its status/history, and without a
  // separate "show dismissed" view to bring it back (see schema.ts's
  // dismissedAt comment). Owner-only, no admin override -- unlike
  // retry/approve/reject this isn't a workflow transition another party
  // needs to see (dismissRequest only refreshes the owner's other tabs).
  router.post('/api/v1/requests/:id/dismiss', zParam(requestIdParamSchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const { id } = c.req.valid('param')

    const request = await getRequestById(deps.db, id)
    if (!request || request.requestedByUserId !== auth.userId) {
      return apiError(c, 404, 'Request not found')
    }

    // Added to Library: pure notification-style hide -- the content already
    // arrived, there's nothing to cancel.
    if (!request.libraryConfirmedAt) {
      const cancel = await cancelRequestInTargets(deps, request, auth.userId)
      if (!cancel.success) {
        return apiError(c, 502, cancel.error ?? 'Could not cancel the download')
      }
    }

    const applied = await dismissRequest(deps.db, id, auth.userId)
    if (!applied) return apiError(c, 404, 'Request not found')
    return c.body(null, 204)
  })

  // "Clear all" on the Added to Library tab only -- same personal-visibility
  // scope as single dismiss, just every already-fulfilled row at once.
  // Deliberately not exposed for Open Requests: those are still in-flight
  // (see dismissAllRequests's doc comment), so clearing them stays
  // individual-dismiss-only, each one gated by its own confirmation.
  router.post('/api/v1/requests/dismiss-all', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const count = await dismissAllRequests(deps.db, auth.userId, 'in_library')
    return c.json({ count })
  })

  // Admin approval queue.
  //
  // Album-kind requests can go stale before an admin ever reviews them: the
  // requester's search only warns about an already-owned album at the
  // moment they search (see /requests/search's alreadyOwned), the
  // album-detail page's request button has no such check at all, and the
  // library sync can independently pick up the album after the request was
  // already submitted. Unlike recommendations (reconcile-fulfillment.ts
  // auto-rejects a still-pending one that turns out to be owned), requests
  // had no equivalent -- a fulfilled-before-approval request just sat in
  // this queue forever, waiting to be approved into a redundant download.
  // Sweep it here, on every load of this queue, using the same
  // already-owned check the search endpoint uses (exact mbid, or same
  // artist + normalized title -- see findAlreadyOwnedAlbums).
  router.get('/api/v1/requests/pending', zQuery(listRequestsQuerySchema), async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    const { limit, offset } = c.req.valid('query')
    const items = await listPendingRequests(deps.db, { limit, offset })

    // Matched by artist and title, whichever id the request carries.
    const albumItems = items.filter(
      (r): r is typeof r & { albumTitle: string } => r.kind === 'album' && !!r.albumTitle,
    )
    const alreadyOwned = await findOwnedAlbumsByName(
      deps.db,
      albumItems.map((r) => ({ id: String(r.id), artistName: r.artistName, title: r.albumTitle })),
    )
    const staleIds = albumItems.filter((r) => alreadyOwned.has(String(r.id))).map((r) => r.id)

    if (staleIds.length === 0) return c.json(items)

    for (const id of staleIds) {
      await resolvePendingRequest(deps.db, id, {
        status: 'rejected',
        rejectionReason: 'Already in your library',
      })
    }

    return c.json(items.filter((r) => !staleIds.includes(r.id)))
  })

  router.post('/api/v1/requests/:id/approve', zParam(requestIdParamSchema), async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response

    const { id } = c.req.valid('param')
    const request = await getRequestById(deps.db, id)
    if (!request) return apiError(c, 404, 'Request not found')
    if (request.status !== 'pending') {
      return apiError(c, 409, `Request is already ${request.status}`)
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      confirmed?: unknown
      monitorOption?: unknown
    }
    if (request.kind === 'artist' && body.confirmed !== true) {
      return apiError(c, 400, 'Approving a whole discography or a follow needs confirming first')
    }
    // The admin may approve a narrower (or the other) scope than was asked for.
    if (
      request.kind === 'artist' &&
      (body.monitorOption === 'all' ||
        body.monitorOption === 'new' ||
        body.monitorOption === 'new_ask') &&
      body.monitorOption !== (request.monitorOption ?? 'all')
    ) {
      await deps.db
        .update(requests)
        .set({ monitorOption: body.monitorOption })
        .where(eq(requests.id, id))
      request.monitorOption = body.monitorOption
    }

    if (request.kind === 'playlist') {
      // OK once: this and every later sync of the playlist fetches its missing songs.
      const started = request.sourcePlaylistId
        ? await deps.approvePlaylistDownloads?.(request.sourcePlaylistId)
        : false
      const status: RequestStatus = started ? 'dispatched' : 'failed'
      const applied = await resolvePendingRequest(deps.db, id, {
        status,
        decidedByUserId: auth.userId,
        targetActions: started
          ? {}
          : { playlist: { status: 'failed', error: 'Playlist not found' } },
      })
      if (!applied) return apiError(c, 409, 'Request was already decided')
      return c.json({ ...request, status, decidedByUserId: auth.userId })
    }

    const { status, targetActions } = await dispatchRequest(
      deps,
      request,
      request.requestedByUserId,
    )
    const applied = await resolvePendingRequest(deps.db, id, {
      status,
      decidedByUserId: auth.userId,
      targetActions,
    })
    if (!applied) {
      return apiError(c, 409, 'Request was already decided')
    }
    await settleWaitingRecommendation(deps.db, id, { status, targetActions }).catch(() => {})
    return c.json({ ...request, status, targetActions, decidedByUserId: auth.userId })
  })

  router.post(
    '/api/v1/requests/:id/reject',
    zParam(requestIdParamSchema),
    zJson(rejectRequestSchema),
    async (c) => {
      const auth = await requireAdmin(c, deps.getUserById)
      if (!auth.ok) return auth.response

      const { id } = c.req.valid('param')
      const { rejectionReason } = c.req.valid('json')
      const request = await getRequestById(deps.db, id)
      if (!request) return apiError(c, 404, 'Request not found')
      if (request.status !== 'pending') {
        return apiError(c, 409, `Request is already ${request.status}`)
      }

      const applied = await resolvePendingRequest(deps.db, id, {
        status: 'rejected',
        decidedByUserId: auth.userId,
        rejectionReason,
      })
      if (!applied) {
        return apiError(c, 409, 'Request was already decided')
      }
      await settleWaitingRecommendation(deps.db, id, { status: 'rejected' }).catch(() => {})
      return c.json({
        ...request,
        status: 'rejected',
        rejectionReason,
        decidedByUserId: auth.userId,
      })
    },
  )

  // Older requests another engine never finished. Admin-only: it covers
  // everyone's requests.
  router.get('/api/v1/requests/stranded', async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    return c.json({ count: (await listStrandedRequests(deps.db)).length, handingOver })
  })

  // Sends each one to the downloader, one at a time in the background. Rows
  // update live through the usual 'request-updated' events.
  let handingOver = false
  router.post('/api/v1/requests/stranded/handover', async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    if (handingOver) return apiError(c, 409, 'Already handing these over')
    const leftovers = await listStrandedRequests(deps.db)
    if (leftovers.length === 0) return c.json({ handingOver: 0 })

    handingOver = true
    void (async () => {
      let sent = 0
      for (const request of leftovers) {
        try {
          const { status, targetActions } = await dispatchRequest(
            deps,
            request,
            request.requestedByUserId,
          )
          await resolveRequest(deps.db, request.id, {
            status,
            decidedByUserId: auth.userId,
            targetActions,
          })
          if (status === 'dispatched') sent++
        } catch (err) {
          console.error(`[requests] handover: request ${request.id} errored:`, errMsg(err))
        }
      }
      console.log(`[requests] handover: ${sent}/${leftovers.length} sent to the downloader`)
    })().finally(() => {
      handingOver = false
    })
    return c.json({ handingOver: leftovers.length }, 202)
  })

  // "Retry failed" on the Open Requests tab -- the caller's own failed rows
  // only (same ownership scope as dismiss-all). Runs in the background: each
  // one is looked up in the catalog and queued, so a big backlog can take far
  // longer than an HTTP request should stay open.
  // Rows update live via the realtime 'request-updated' events.
  router.post('/api/v1/requests/retry-failed', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const userId = auth.userId
    if (retryingUsers.has(userId)) {
      return apiError(c, 409, 'A retry of failed requests is already running')
    }

    const failed = await listFailedOpenRequests(deps.db, userId)
    if (failed.length === 0) return c.json({ retrying: 0 })

    retryingUsers.add(userId)
    void (async () => {
      let dispatched = 0
      for (const request of failed) {
        try {
          const { status, targetActions } = await dispatchRequest(deps, request, userId)
          await resolveRequest(deps.db, request.id, {
            status,
            decidedByUserId: userId,
            targetActions,
          })
          if (status === 'dispatched') dispatched++
        } catch (err) {
          console.error(`[requests] retry-failed: request ${request.id} errored:`, errMsg(err))
        }
      }
      console.log(`[requests] retry-failed: ${dispatched}/${failed.length} sent again`)
    })().finally(() => {
      retryingUsers.delete(userId)
      // One last refresh once the run is over, so the list sees
      // retryingFailed flip back to false.
      const last = failed[failed.length - 1]
      if (last) realtimeBroker.publish(userId, { type: 'request-updated', requestId: last.id })
    })

    return c.json({ retrying: failed.length }, 202)
  })

  // Re-attempt dispatch for a request that
  // failed, or one that got created but never actually reached dispatch
  // (see index.ts's autoRequestMissingPlaylistTracks -- an interrupted
  // playlist-import batch can leave a row 'pending' with no targetActions,
  // which otherwise sits stuck forever with nothing in the UI to act on it).
  // Usable by the request's own owner or an admin, not just an admin, since
  // a 'failed' request (a catalog timeout, transient network error, etc.) is
  // routine and the owner shouldn't have to find an admin to unstick it.
  router.post('/api/v1/requests/:id/retry', zParam(requestIdParamSchema), async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response

    const { id } = c.req.valid('param')
    const request = await getRequestById(deps.db, id)
    if (!request) return apiError(c, 404, 'Request not found')

    const actor = await deps.getUserById(auth.userId)
    if (!actor) return notAuthenticated(c)
    const isOwnRequest = request.requestedByUserId === auth.userId
    if (!isOwnRequest && !actor.isAdmin && !actor.isOwner) {
      return apiError(c, 403, 'Not authorized to retry this request')
    }

    const owner = await deps.getUserById(request.requestedByUserId)
    const ownerAutoDispatches =
      !!owner && (owner.isAdmin || owner.isOwner || owner.autoApproveRequests === true)
    const retryable =
      (request.status === 'failed' && request.kind !== 'playlist') ||
      (request.status === 'pending' && request.targetActions == null && ownerAutoDispatches)
    if (!retryable) {
      return apiError(c, 409, `Request is ${request.status} and cannot be retried`)
    }

    const { status, targetActions } = await dispatchRequest(
      deps,
      request,
      request.requestedByUserId,
    )
    await resolveRequest(deps.db, id, {
      status,
      decidedByUserId: auth.userId,
      targetActions,
    })
    return c.json({ ...request, status, targetActions, decidedByUserId: auth.userId })
  })

  // Whether a playlist's missing songs may be downloaded: members' playlists
  // ask an admin once (see autoRequestMissingPlaylistTracks in index.ts).
  // 'approved' also covers owners who skip approval; 'declined' offers a
  // way to ask again.
  async function playlistDownloadState(playlistId: number, userId: number) {
    const [pl] = await deps.db
      .select({
        userId: playlists.userId,
        name: playlists.name,
        coverUrl: playlists.coverUrl,
        approved: playlists.missingDownloadsApproved,
      })
      .from(playlists)
      .where(eq(playlists.id, playlistId))
      .limit(1)
    if (!pl || pl.userId !== userId) return null
    const owner = await deps.getUserById(userId)
    if (pl.approved || skipsApproval(owner)) return { pl, state: 'approved' as const }
    const [last] = await deps.db
      .select({ status: requests.status })
      .from(requests)
      .where(and(eq(requests.kind, 'playlist'), eq(requests.sourcePlaylistId, playlistId)))
      .orderBy(desc(requests.createdAt))
      .limit(1)
    const state =
      last?.status === 'pending' ? 'waiting' : last?.status === 'rejected' ? 'declined' : 'none'
    return { pl, state }
  }

  router.get('/api/v1/playlists/:id/download-approval', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id)) return apiError(c, 400, 'Invalid playlist id')
    const found = await playlistDownloadState(id, auth.userId)
    if (!found) return apiError(c, 404, 'Playlist not found')
    return c.json({ state: found.state })
  })

  router.post('/api/v1/playlists/:id/download-approval', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id)) return apiError(c, 400, 'Invalid playlist id')
    const found = await playlistDownloadState(id, auth.userId)
    if (!found) return apiError(c, 404, 'Playlist not found')
    if (found.state === 'approved' || found.state === 'waiting') {
      return c.json({ state: found.state })
    }
    const [{ n } = { n: 0 }] = await deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(playlistMissingTracks)
      .where(eq(playlistMissingTracks.playlistId, id))
    const created = await createRequest(deps.db, {
      requestedByUserId: auth.userId,
      kind: 'playlist',
      artistMbid: '',
      artistName: found.pl.name,
      albumTitle: `${n} missing song${n === 1 ? '' : 's'}`,
      coverUrl: found.pl.coverUrl ?? undefined,
      sourcePlaylistId: id,
    })
    const requester = await deps.getUserById(auth.userId)
    void notifyRequestEvent(
      deps,
      'request_pending_approval',
      created,
      requester?.username ?? 'Someone',
    )
    return c.json({ state: 'waiting' }, 201)
  })

  return router
}
