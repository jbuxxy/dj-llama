import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { HealthCheckResult } from '@/core/library/types'
import type { NotificationChannel } from '@/core/notifications/types'
import type { GenreCoverage } from '@/core/types'

export type RecommendationBatchSourceConfig = Record<string, unknown> & {
  trigger?: 'manual' | 'scheduled'
}

export type JobMetadata = Record<string, unknown> & {
  trigger?: 'manual' | 'scheduled'
  seedArtist?: string
  genreCoverage?: GenreCoverage
}

export const settings = pgTable('settings', {
  id: serial('id').primaryKey(),
  // Server owner's (accountID 1) resolved Plex connection -- the one data-access
  // token used for anything Plex's API only exposes server-wide (history, etc).
  // Per-user browsing/playlist actions use each user's own resolved token
  // (users.plex_token) instead, wherever Plex itself filters by token.
  plexAdminUrl: text('plex_admin_url'),
  plexAdminToken: text('plex_admin_token'),
  plexMachineIdentifier: text('plex_machine_identifier'),
  // Admin-picked during first login (see auth-plex.ts's select-library step) --
  // not auto-detected, since Plex types audiobook libraries as "artist" too,
  // same as real music libraries. A user is authorized if they have access to
  // ANY section in this list; at least one is required to complete bootstrap.
  plexMusicSectionIds: text('plex_music_section_ids').array(),
  aiProvider: text('ai_provider'),
  aiApiKey: text('ai_api_key'),
  aiModel: text('ai_model'),
  aiBaseUrl: text('ai_base_url'),
  audiodbApiKey: text('audiodb_api_key'),
  // What other apps (a dashboard's Music recommendations) send as their Bearer token to
  // /api/v1/integrations/recommendations. Made on first use; Settings -> Administration
  // -> API Key shows it and makes a new one. DJLLAMA_INTEGRATIONS_TOKEN, if set, wins.
  integrationsApiKey: text('integrations_api_key'),
  audiodbProxyImages: boolean('audiodb_proxy_images').notNull().default(false),
  wikidataEnabled: boolean('wikidata_enabled').notNull().default(true),
  preferences: jsonb('preferences').$type<Preferences>(),
  setupComplete: boolean('setup_complete').default(false).notNull(),
  librarySyncIntervalHours: integer('library_sync_interval_hours').notNull().default(6),
  // Built-in downloader (core/acquire): fetches what's requested or missing.
  // Off pauses all downloading.
  downloaderEnabled: boolean('downloader_enabled').notNull().default(true),
  deezerArl: text('deezer_arl'),
  slskdUrl: text('slskd_url'),
  slskdApiKey: text('slskd_api_key'),
  // Where slskd's finished downloads appear inside DJ Llama's container.
  slskdDownloadsPath: text('slskd_downloads_path'),
  // Sources switched off in Settings; they keep their place in the order.
  downloaderDisabledSources: text('downloader_disabled_sources')
    .array()
    .notNull()
    .default(sql`ARRAY[]::text[]`),
  downloaderSourceOrder: text('downloader_source_order')
    .array()
    .notNull()
    .default(sql`ARRAY['deezer','soulseek','usenet','youtube']::text[]`),
  // Quality slider (core/acquire/quality.ts): minimum <= preferred <= maximum.
  qualityMinimum: text('quality_minimum').notNull().default('standard'),
  qualityPreferred: text('quality_preferred').notNull().default('high'),
  qualityMaximum: text('quality_maximum').notNull().default('lossless'),
  // Library root as DJ Llama sees it, and as Plex sees the same folder (for
  // targeted Plex scans after an import).
  musicRootPath: text('music_root_path'),
  plexMusicRootPath: text('plex_music_root_path'),
  downloaderWorkPath: text('downloader_work_path'),
  // Usenet (phase 2, albums only): Prowlarr searches the indexers, SABnzbd
  // downloads; finished folders are read from usenetDownloadsPath.
  prowlarrUrl: text('prowlarr_url'),
  prowlarrApiKey: text('prowlarr_api_key'),
  sabnzbdUrl: text('sabnzbd_url'),
  sabnzbdApiKey: text('sabnzbd_api_key'),
  sabnzbdCategory: text('sabnzbd_category').notNull().default('djllama'),
  usenetDownloadsPath: text('usenet_downloads_path'),
  // Replace files kept below the preferred quality when a closer copy appears.
  upgradesEnabled: boolean('upgrades_enabled').notNull().default(true),
  digestLastSentAt: timestamp('digest_last_sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

export const libraryHealthState = pgTable('library_health_state', {
  id: serial('id').primaryKey(),
  checks: jsonb('checks').$type<HealthCheckResult[]>().notNull().default([]),
  lastStartedAt: timestamp('last_started_at', { withTimezone: true }),
  lastCompletedAt: timestamp('last_completed_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    username: text('username').unique().notNull(),
    passwordHash: text('password_hash').notNull(),
    isAdmin: boolean('is_admin').default(false).notNull(),
    email: text('email'),
    plexAccountId: integer('plex_account_id'),
    authProvider: text('auth_provider').notNull().default('local'),
    // Set exactly once, at bootstrap, for the Plex identity that was verified
    // (via Plex's own `owned: true` resource flag) to actually own the
    // configured server -- never re-derived afterward, and never true for
    // anyone else. The permanent admin: no one, including other admins, can
    // demote this user (see users.ts route). Do not confuse with isAdmin,
    // which other users can also hold and can be revoked.
    isOwner: boolean('is_owner').notNull().default(false),
    // Whether this Plex identity currently has access to the admin-picked
    // Music library section(s) -- set at login time and refreshed by the
    // periodic Plex user sync (core/auth/plex-user-sync.ts). Someone can have
    // real server access but not this, in which case they get a "contact
    // your admin" screen instead of the app rather than being blocked from
    // logging in at all.
    hasMusicAccess: boolean('has_music_access').notNull().default(false),
    // Set by the sync job when this Plex identity no longer appears in the
    // server's shared-users list at all (fully unshared, not just lost Music
    // access). Null means still has server access. Soft revoke, not a hard
    // delete -- some tables reference users.id without ON DELETE CASCADE, and
    // an automated job should never risk losing recommendation/request
    // history to a transient Plex API hiccup.
    plexAccessRevokedAt: timestamp('plex_access_revoked_at', { withTimezone: true }),
    // Admin-granted trust flag for the manual search/request workflow (requests
    // table below) -- distinct from preferences.autoApproveEnabled, which is
    // that user's own setting for the separate AI-recommendation pipeline.
    // A trusted user's requests go to the downloader immediately instead of
    // sitting in the admin approval queue. Admins and the owner always
    // auto-dispatch their own requests regardless of this flag.
    autoApproveRequests: boolean('auto_approve_requests').notNull().default(false),
    preferences: jsonb('preferences').$type<Preferences>(),
    plexUrl: text('plex_url'),
    plexToken: text('plex_token'),
    plexSectionId: text('plex_section_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // "Your Taste" dashboard widget: populated synchronously the first time
    // it's requested (see getTasteProfile in index.ts), then served from
    // here and only recomputed once TASTE_PROFILE_TTL_MS has elapsed --
    // computing it fresh on every dashboard load would mean a Plex fetch
    // plus an AI call (for the title/reasoning) on every page view.
    tasteProfileCache: jsonb('taste_profile_cache').$type<TasteProfileCache>(),
    tasteProfileCachedAt: timestamp('taste_profile_cached_at', { withTimezone: true }),
    // Scoring weights fitted to this user's recommendation outcomes (see
    // core/listening/learn-weights.ts). Kept out of `preferences` so writing
    // them never turns an inherit-global user into a custom-preferences one;
    // used only when preferences.autoTuneWeights is on.
    learnedWeights: jsonb('learned_weights').$type<LearnedWeights>(),
  },
  (table) => ({
    emailUniqueIdx: uniqueIndex('users_email_unique_idx')
      .on(table.email)
      .where(sql`${table.email} IS NOT NULL`),
    plexAccountIdUniqueIdx: uniqueIndex('users_plex_account_id_unique_idx')
      .on(table.plexAccountId)
      .where(sql`${table.plexAccountId} IS NOT NULL`),
  }),
)

export type TasteProfileGenre = {
  genre: string
  count: number
  percentage: number
}

export type TasteProfileCache = {
  genres: TasteProfileGenre[]
  // AI-generated persona title + reasoning (see buildTasteProfilePrompt in
  // core/providers/prompt.ts) -- absent when no AI provider is configured,
  // in which case the widget shows genres only.
  title?: string
  reasoning?: string
}

export const genres = pgTable(
  'genres',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    source: text('source').notNull(),
    parentGenreId: integer('parent_genre_id').references((): AnyPgColumn => genres.id),
    artistCount: integer('artist_count').default(0),
    cachedAt: timestamp('cached_at', { withTimezone: true }),
  },
  (table) => ({
    parentGenreIdx: index('genres_parent_genre_id_idx').on(table.parentGenreId),
  }),
)

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    userId: integer('user_id').references(() => users.id),
    enabled: boolean('enabled').notNull().default(true),
    sourceType: text('source_type').notNull(),
    sourceProvider: text('source_provider').notNull(),
    sourceConfig: jsonb('source_config').notNull().$type<Record<string, unknown>>(),
    maxArtistsPerRun: integer('max_artists_per_run').notNull().default(20),
    listenerRange: jsonb('listener_range').$type<{ min?: number; max?: number } | null>(),
    cron: text('cron').notNull(),
    action: text('action').notNull().default('add_to_recommendations'),
    scoreThreshold: real('score_threshold'),
    scoringWeightPreset: text('scoring_weight_preset').default('default'),
    scoringWeightOverrides: jsonb('scoring_weight_overrides').$type<Record<
      string,
      number
    > | null>(),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastResultCount: integer('last_result_count'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index('subscriptions_user_id_idx').on(table.userId),
    enabledIdx: index('subscriptions_enabled_idx').on(table.enabled),
  }),
)

export type TopTrack = {
  name: string
  previewUrl?: string
  durationMs?: number
}

export type TopTracksCache = {
  tracks: TopTrack[]
  cachedAt: string
}

export const artists = pgTable(
  'artists',
  {
    id: serial('id').primaryKey(),
    // DJ Llama's own id for the artist: stable, opaque, never sent anywhere.
    // New artists get one made from their catalog id (catalog/artist-id.ts);
    // older rows keep the value they were created with.
    artistKey: uuid('artist_key').unique().notNull(),
    // Only for services keyed by MusicBrainz (ListenBrainz, fanart.tv,
    // musicinfo); nothing depends on it being set.
    musicbrainzId: uuid('musicbrainz_id'),
    // "apple:123" (or "deezer:456"): the artist in the music catalog.
    catalogArtistId: text('catalog_artist_id'),
    catalogCheckedAt: timestamp('catalog_checked_at', { withTimezone: true }),
    name: text('name').notNull(),
    disambiguation: text('disambiguation'),
    tags: text('tags').array(),
    genres: text('genres').array(),
    imageUrl: text('image_url'),
    logoUrl: text('logo_url'),
    streamingUrls: jsonb('streaming_urls').$type<Record<string, string>>(),
    imageFailedAt: timestamp('image_failed_at', { withTimezone: true }),
    cachedAt: timestamp('cached_at', { withTimezone: true }),
    genresCachedAt: timestamp('genres_cached_at', { withTimezone: true }),
    beginYear: integer('begin_year'),
    endYear: integer('end_year'),
    topTracks: jsonb('top_tracks').$type<TopTracksCache>(),
    description: jsonb('description').$type<Record<string, string> | null>(),
    externalLinks: jsonb('external_links').$type<Record<string, string> | null>(),
    wikidataId: text('wikidata_id'),
    wikidataFetchedAt: timestamp('wikidata_fetched_at', { withTimezone: true }),
    wikidataFailedAt: timestamp('wikidata_failed_at', { withTimezone: true }),
  },
  (table) => ({
    // getArtistGenresByNames matches on lower(name)
    nameLowerIdx: index('artists_name_lower_idx').on(sql`lower(${table.name})`),
    musicbrainzIdIdx: index('artists_musicbrainz_id_idx').on(table.musicbrainzId),
    catalogArtistIdIdx: index('artists_catalog_artist_id_idx').on(table.catalogArtistId),
    // Created by migration 0029; declared here so schema and DB agree.
    genresGinIdx: index('artists_genres_gin_idx').using('gin', table.genres),
    tagsGinIdx: index('artists_tags_gin_idx').using('gin', table.tags),
  }),
)

export const artistGenreAliases = pgTable(
  'artist_genre_aliases',
  {
    id: serial('id').primaryKey(),
    source: text('source').notNull(),
    nameNormalized: text('name_normalized').notNull(),
    artistKey: uuid('artist_key')
      .references(() => artists.artistKey, { onDelete: 'cascade' })
      .notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    sourceNameUnique: uniqueIndex('artist_genre_aliases_source_name_unique').on(
      table.source,
      table.nameNormalized,
    ),
    artistKeyIdx: index('artist_genre_aliases_artist_key_idx').on(table.artistKey),
  }),
)

export const rateLimitBuckets = pgTable('rate_limit_buckets', {
  key: text('key').primaryKey(),
  tokens: numeric('tokens', { precision: 10, scale: 4 }).notNull(),
  lastRefillAt: timestamp('last_refill_at', { withTimezone: true }).defaultNow().notNull(),
})

export const recommendationBatches = pgTable(
  'recommendation_batches',
  {
    id: serial('id').primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    sourceConfig: jsonb('source_config').$type<RecommendationBatchSourceConfig | null>(),
    stats: jsonb('stats'),
    status: text('status').notNull().default('running'),
    subscriptionId: integer('subscription_id').references(() => subscriptions.id),
  },
  (table) => ({
    subscriptionIdx: index('recommendation_batches_subscription_id_idx').on(table.subscriptionId),
    createdAtIdx: index('recommendation_batches_created_at_id_idx').on(table.createdAt, table.id),
  }),
)

export const recommendations = pgTable(
  'recommendations',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id),
    artistId: integer('artist_id')
      .references(() => artists.id)
      .notNull(),
    batchId: integer('batch_id')
      .references(() => recommendationBatches.id)
      .notNull(),
    score: real('score').notNull(),
    sources: jsonb('sources').$type<Record<string, number>>(),
    aiReasoning: text('ai_reasoning'),
    status: text('status').notNull().default('pending'),
    kind: text('kind').notNull().default('artist'),
    dispatchError: text('dispatch_error'),
    recommendedReleaseGroupId: text('recommended_release_group_id'),
    recommendedReleaseGroupTitle: text('recommended_release_group_title'),
    // The picked album's cover. Albums picked from Apple Music store their
    // catalog id ("apple:123") in recommended_release_group_id; older picks
    // hold a MusicBrainz release group (covers then come from the Cover Art
    // Archive).
    recommendedCoverUrl: text('recommended_cover_url'),
    // When an older MusicBrainz album pick was last looked up in the catalog
    // (core/migrate/catalog-ids.ts); set whether or not it matched.
    catalogCheckedAt: timestamp('catalog_checked_at', { withTimezone: true }),
    targetActions: jsonb('target_actions').$type<Record<string, unknown>>(),
    rejectionReason: text('rejection_reason'),
    rejectionReasonText: text('rejection_reason_text'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    actedOnAt: timestamp('acted_on_at', { withTimezone: true }),
    // When an undecided pick left Discover (status 'expired'); it can come
    // back once it has been away a while (core/recommendations/discover-queue.ts).
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    // Set once the library sync actually finds this artist/album by mbid
    // (see core/library/reconcile-fulfillment.ts) -- distinct from `status`,
    // which only ever reflected "the download was queued," never whether it
    // actually arrived. Null = not yet confirmed; layered on top of status
    // as a separate "In Library" badge rather than replacing it.
    libraryConfirmedAt: timestamp('library_confirmed_at', { withTimezone: true }),
    // Did it stick? Set by the nightly outcome job (core/listening/outcomes.ts)
    // from the user's plays in the window after libraryConfirmedAt. Null =
    // not confirmed yet, or still inside the window without becoming a keeper.
    outcome: text('outcome').$type<RecommendationOutcome>(),
    outcomePlays: integer('outcome_plays'),
    outcomeSkipRate: real('outcome_skip_rate'),
    outcomeAt: timestamp('outcome_at', { withTimezone: true }),
  },
  (table) => ({
    batchIdx: index('recommendations_batch_idx').on(table.batchId),
    artistIdx: index('recommendations_artist_idx').on(table.artistId),
    userStatusScoreIdx: index('recommendations_user_status_score_idx').on(
      table.userId,
      table.status,
      table.score,
    ),
    userCreatedIdx: index('recommendations_user_created_idx').on(table.userId, table.createdAt),
    userActedOnIdx: index('recommendations_user_acted_on_idx').on(table.userId, table.actedOnAt),
    statusActedOnIdx: index('recommendations_status_acted_on_idx').on(
      table.status,
      table.actedOnAt,
    ),
    // Admin activity feed: WHERE acted_on_at IS NOT NULL ORDER BY acted_on_at DESC
    actedOnIdx: index('recommendations_acted_on_idx').on(table.actedOnAt),
  }),
)

// A user explicitly searching for and requesting a specific artist/album,
// gated by admin approval -- distinct from `recommendations` (AI-curated
// suggestions the user self-serve approves, no admin gate). Dispatch reuses
// the same DestinationTarget.addArtist/addAlbum machinery as recommendation
// approval (see server/routes/requests.ts).
export const requests = pgTable(
  'requests',
  {
    id: serial('id').primaryKey(),
    requestedByUserId: integer('requested_by_user_id')
      .references(() => users.id)
      .notNull(),
    kind: text('kind').notNull(), // 'artist' | 'album' | 'track' | 'playlist'
    // kind = 'artist': 'all' fetches the whole discography (albums + EPs),
    // 'new' follows the artist and fetches only new releases. Null = 'all'.
    monitorOption: text('monitor_option'),
    artistMbid: text('artist_mbid').notNull(),
    artistName: text('artist_name').notNull(),
    // Set only for kind = 'album'.
    releaseGroupMbid: text('release_group_mbid'),
    albumTitle: text('album_title'),
    coverUrl: text('cover_url'),
    // 'pending' | 'dispatched' | 'failed' | 'rejected'. Dispatch happens
    // synchronously at approval time (same as recommendation approval), so
    // there is no separate 'approved-but-not-dispatched-yet' state.
    status: text('status').notNull().default('pending'),
    targetActions: jsonb('target_actions').$type<Record<string, unknown>>(),
    rejectionReason: text('rejection_reason'),
    decidedByUserId: integer('decided_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    // Set once the library sync actually finds this artist/album by mbid
    // (see core/library/reconcile-fulfillment.ts) -- distinct from `status`,
    // which only ever reflected "the download was queued," never whether it
    // actually arrived. Null = not yet confirmed; layered on top of status
    // as a separate "In Library" badge rather than replacing it.
    libraryConfirmedAt: timestamp('library_confirmed_at', { withTimezone: true }),
    // User-initiated "remove from My Requests" -- a pure UI declutter action,
    // not a status transition. Null = still visible. Permanent (no undo UI);
    // the row and its status/history are untouched, just excluded from the
    // My Requests list query. Taste-profile/playlist signal queries (see
    // listRequestsForUser's excludeDismissed param) ignore this entirely.
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    // The playlist whose missing-track import auto-created this request (see
    // index.ts's autoRequestMissingPlaylistTracks), so the dashboard activity
    // feed can name it. Null for every other request path, for rows created
    // before this column existed, and once that playlist is deleted.
    sourcePlaylistId: integer('source_playlist_id').references(() => playlists.id, {
      onDelete: 'set null',
    }),
    // kind = 'track' (built-in downloader): the song itself, keyed by ISRC
    // rather than a MusicBrainz id -- artistMbid is '' when no MBID is known.
    trackTitle: text('track_title'),
    isrc: text('isrc'),
    durationMs: integer('duration_ms'),
    // Catalog ids ("apple:123", "deezer:456") -- how Search & Request names
    // what was asked for. artistMbid/releaseGroupMbid stay for requests
    // that came from MusicBrainz-keyed places (Discover picks).
    catalogArtistId: text('catalog_artist_id'),
    catalogAlbumId: text('catalog_album_id'),
    // When an older MusicBrainz album request was last looked up in the
    // catalog (core/migrate/catalog-ids.ts); set whether or not it matched.
    catalogCheckedAt: timestamp('catalog_checked_at', { withTimezone: true }),
  },
  (table) => ({
    requestedByCreatedIdx: index('requests_requested_by_created_idx').on(
      table.requestedByUserId,
      table.createdAt,
    ),
    statusCreatedIdx: index('requests_status_created_idx').on(table.status, table.createdAt),
  }),
)

export const jobRuns = pgTable(
  'job_runs',
  {
    id: serial('id').primaryKey(),
    type: text('type').notNull(), // 'pipeline' | 'quick_discover' | 'target' | 'playlist' | 'library_sync'
    status: text('status').notNull(), // 'running' | 'completed' | 'failed' | 'stuck' | 'interrupted'
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    durationMs: integer('duration_ms'),
    error: text('error'),
    metadata: jsonb('metadata').$type<JobMetadata>().notNull().default({}),
    sourceResults: jsonb('source_results'),
    subscriptionId: integer('subscription_id').references(() => subscriptions.id, {
      onDelete: 'set null',
    }),
    batchId: integer('batch_id').references(() => recommendationBatches.id, {
      onDelete: 'set null',
    }),
  },
  (table) => ({
    userIdx: index('job_runs_user_id_idx').on(table.userId),
    batchIdx: index('job_runs_batch_id_idx').on(table.batchId),
    subscriptionIdx: index('idx_job_runs_subscription')
      .on(table.subscriptionId)
      .where(sql`${table.subscriptionId} IS NOT NULL`),
    typeStartedAtIdx: index('job_runs_type_started_at_idx').on(table.type, table.startedAt),
    // listJobs with no type filter orders by started_at; jobHealth by completed_at
    startedAtIdx: index('job_runs_started_at_idx').on(table.startedAt),
    completedAtIdx: index('job_runs_completed_at_idx').on(table.completedAt),
  }),
)

export const sessions = pgTable(
  'sessions',
  {
    token: text('token').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    userExpiresIdx: index('sessions_user_expires_idx').on(table.userId, table.expiresAt),
    expiresIdx: index('sessions_expires_idx').on(table.expiresAt),
  }),
)

export const artistMetadata = pgTable('artist_metadata', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  nameNormalized: text('name_normalized').notNull().unique(),
  spotifyGenres: text('spotify_genres').array(),
  spotifyPopularity: integer('spotify_popularity'),
  deezerFans: integer('deezer_fans'),
  cachedAt: timestamp('cached_at', { withTimezone: true }).defaultNow(),
})

export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    provider: text('provider').notNull(),
    accessToken: text('access_token').notNull(),
    refreshToken: text('refresh_token'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    scopes: text('scopes'),
    clientId: text('client_id'),
    clientSecret: text('client_secret'),
    // Connected account's own identity/tier, e.g. Spotify's display_name and
    // product ("premium"/"free"/"open") from GET /v1/me -- lets the settings
    // UI show "Connected as X" instead of just a boolean connected state.
    accountLabel: text('account_label'),
    accountTier: text('account_tier'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique('oauth_tokens_user_provider').on(t.userId, t.provider)],
)

export const playlists = pgTable(
  'playlists',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // Imported playlists only: the source playlist's own cover image (a
    // Spotify/Deezer/Apple Music/YouTube Music CDN URL), refreshed on every
    // re-sync. Null for generated playlists, which have no source cover.
    coverUrl: text('cover_url'),
    strategy: text('strategy').notNull(),
    targetIds: jsonb('target_ids').$type<number[]>().default([]).notNull(),
    schedule: text('schedule'),
    config: jsonb('config').$type<PlaylistConfig>(),
    lastGeneratedAt: timestamp('last_generated_at', { withTimezone: true }),
    trackCount: integer('track_count').default(0),
    enabled: boolean('enabled').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // Explicit lifecycle state, replacing the old implicit "non-null
    // lastGeneratedAt = currently live" convention. 'active' = generated and
    // pushed (or seasonal/live for its window); 'pending_review' = generated,
    // waiting on the user or an auto-add toggle; 'expired' = review window
    // lapsed with no action taken.
    status: text('status').notNull().default('active'),
    pushedToPlex: boolean('pushed_to_plex').notNull().default(false),
    // Null = never expires (always true for ai_prompt/manual playlists, and
    // for anything currently 'active'). Non-null = the review-expiry tick
    // will tear this playlist down once passed, if still 'pending_review'.
    reviewExpiresAt: timestamp('review_expires_at', { withTimezone: true }),
    // import strategy only: whether re-syncing this playlist actually pushes
    // the mirrored tracks to Plex, vs. just resolving/flagging missing
    // entries without touching Plex at all. Default off -- some imports are
    // only meant to surface what's missing from the library, not maintain a
    // live Plexamp playlist. Every other strategy always pushes per the
    // autoPush logic in executePlaylistGeneration and ignores this column.
    autoPushToPlex: boolean('auto_push_to_plex').notNull().default(false),
    // Built-in downloader: an admin has OK'd fetching this playlist's missing
    // songs (members' playlists ask once, via a kind='playlist' request).
    // Admins', the owner's and Auto-Approve users' playlists never ask.
    missingDownloadsApproved: boolean('missing_downloads_approved').notNull().default(false),
    // ai_prompt (Mediasage) only: a short AI/generator-produced blurb shown
    // alongside the generated title -- see core/playlists/mix-title.ts's
    // generateMixDescription(). Null for every other strategy.
    description: text('description'),
    // import strategy only: the source playlist can't be found (made private or
    // deleted) since then, and when it's next tried by itself. See
    // core/playlists/source-gone.ts.
    sourceGoneAt: timestamp('source_gone_at', { withTimezone: true }),
    sourceRetryAt: timestamp('source_retry_at', { withTimezone: true }),
  },
  (table) => ({
    userIdx: index('playlists_user_id_idx').on(table.userId),
    enabledLastGeneratedIdx: index('playlists_enabled_last_generated_idx').on(
      table.enabled,
      table.lastGeneratedAt,
    ),
    statusReviewExpiresIdx: index('playlists_status_review_expires_idx').on(
      table.status,
      table.reviewExpiresAt,
    ),
  }),
)

export const playlistTracks = pgTable(
  'playlist_tracks',
  {
    id: serial('id').primaryKey(),
    playlistId: integer('playlist_id')
      .references(() => playlists.id, { onDelete: 'cascade' })
      .notNull(),
    artistName: text('artist_name').notNull(),
    trackName: text('track_name'),
    mbid: text('mbid'),
    spotifyUri: text('spotify_uri'),
    deezerId: text('deezer_id'),
    localPath: text('local_path'),
    // Plex's id for a local track -- joins track_features for the BPM/key
    // badges and energy arc on the playlist page.
    ratingKey: text('rating_key'),
    position: integer('position').notNull(),
  },
  (table) => ({
    playlistPositionIdx: index('playlist_tracks_playlist_position_idx').on(
      table.playlistId,
      table.position,
    ),
  }),
)

// Tracks from an imported external playlist (strategy 'import') that Plex
// couldn't match, reconciled on every re-sync (core/playlists/external-import.ts)
// instead of being re-flagged as a fresh `recommendations` row every run --
// that was the old behavior, and it stacked an unbounded number of duplicate
// entries for anything that stayed missing across syncs. A row disappears
// the moment its track is no longer in the unmatched set (added to the
// library, or the source playlist dropped it), and reappears next sync if
// it's still actually missing.
export const playlistMissingTracks = pgTable(
  'playlist_missing_tracks',
  {
    id: serial('id').primaryKey(),
    playlistId: integer('playlist_id')
      .references(() => playlists.id, { onDelete: 'cascade' })
      .notNull(),
    artistName: text('artist_name').notNull(),
    trackName: text('track_name').notNull(),
    albumTitle: text('album_title'),
    // The source playlist's own album art for this track (Spotify/Deezer/
    // Apple Music/YouTube Music CDN URL), so a missing track can show its
    // cover. Null for rows from before this column existed.
    coverUrl: text('cover_url'),
    // null = legacy row from before this column existed, treated like 'not_found'.
    // 'not_found': Plex genuinely has no matching track. 'search_error': the Plex
    // search itself failed/timed out, so this may just need a retry rather than
    // a download -- see targets/plex-playlist.ts searchTrack().
    reason: text('reason'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    naturalKey: uniqueIndex('playlist_missing_tracks_natural_key_idx').on(
      table.playlistId,
      table.artistName,
      table.trackName,
    ),
    playlistIdx: index('playlist_missing_tracks_playlist_idx').on(table.playlistId),
  }),
)

// One row per play of a track: completed plays (Plex scrobbles) plus the
// early stops and skips the webhook session tracker sees (see
// core/listening/sessions.ts and server/routes/webhooks.ts), and completed
// plays backfilled nightly from Plex's history API for users whose webhooks
// aren't set up (core/listening/history-backfill.ts). Feeds recent-play taste
// signals, track skip penalties and recommendation outcomes. Pruned by age
// (LISTENING_RETENTION_DAYS), not by row count, so a year of history survives
// for the outcome window.
export const listeningEvents = pgTable(
  'listening_events',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    ratingKey: text('rating_key'),
    artistName: text('artist_name').notNull(),
    trackName: text('track_name').notNull(),
    albumName: text('album_name'),
    durationMs: integer('duration_ms'),
    listenedMs: integer('listened_ms'),
    completed: boolean('completed').notNull().default(true),
    skipped: boolean('skipped').notNull().default(false),
    source: text('source').$type<'webhook' | 'history'>().notNull().default('webhook'),
    playedAt: timestamp('played_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    userPlayedAtIdx: index('listening_events_user_played_at_idx').on(table.userId, table.playedAt),
    userRatingKeyIdx: index('listening_events_user_rating_key_idx').on(
      table.userId,
      table.ratingKey,
    ),
    // Makes the nightly history backfill idempotent.
    uniquePlay: uniqueIndex('listening_events_user_key_played_uniq').on(
      table.userId,
      table.ratingKey,
      table.playedAt,
    ),
  }),
)

// Per-track audio features for DJ-style playlist ordering (core/audio/),
// keyed by Plex ratingKey. part_key detects a replaced file (re-analyze);
// error rows remember a failure so a broken file isn't retried every run.
export const trackFeatures = pgTable('track_features', {
  ratingKey: text('rating_key').primaryKey(),
  partKey: text('part_key').notNull(),
  bpm: real('bpm'),
  bpmConfidence: real('bpm_confidence'),
  camelot: text('camelot'),
  keyName: text('key_name'),
  keyConfidence: real('key_confidence'),
  energy: real('energy'),
  durationMs: integer('duration_ms'),
  error: text('error'),
  analyzedAt: timestamp('analyzed_at', { withTimezone: true }).defaultNow().notNull(),
})

// What Plex's own music analysis knows about a track (core/audio/plex-sonic.ts):
// loudness (EBU R128 integrated loudness + range) for every track, the
// intro/outro level ramps, and Gracenote mood tags. Cheap metadata reads --
// no audio download -- so it covers whole playlists immediately, where
// track_features (our BPM/key analysis) fills in over time. sonic_analyzed
// tracks are the ones Plex's sonic analysis has reached; only those have
// sonic neighbors.
export const plexTrackSonic = pgTable('plex_track_sonic', {
  ratingKey: text('rating_key').primaryKey(),
  loudness: real('loudness'),
  lra: real('lra'),
  introSec: real('intro_sec'),
  outroSec: real('outro_sec'),
  moods: text('moods').array().notNull().default(sql`'{}'::text[]`),
  // Null until Plex actually provides them: the voice flag is only trusted
  // once Plex reports a vocal track somewhere (it reads false everywhere
  // while analysis is incomplete), tempo/key once Plex exposes them.
  hasVocals: boolean('has_vocals'),
  bpm: real('bpm'),
  camelot: text('camelot'),
  sonicAnalyzed: boolean('sonic_analyzed').notNull().default(false),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull(),
})

// One vector per artist for semantic similarity ("more like this", the taste
// map, the semantic score signal) -- see core/embeddings/. Keyed by MBID when
// known ("mbid:<uuid>"), else by normalized name ("name:<normalized>"), so
// library artists without a MusicBrainz match still get a point. Vectors are
// unit-length; text_hash skips re-embedding unchanged artists. No pgvector:
// at a few thousand rows an in-memory scan is faster than the round trip,
// and it works on PGlite too.
export const artistEmbeddings = pgTable('artist_embeddings', {
  key: text('key').primaryKey(),
  name: text('name').notNull(),
  mbid: uuid('mbid'),
  model: text('model').notNull(),
  vector: real('vector').array().notNull(),
  textHash: text('text_hash').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

// One row per AI call (see core/providers/metered.ts): what it was for, the
// tokens it used, and the estimated cost at record time (core/providers/
// pricing.ts). Feeds the AI usage dashboard and the monthly budget check.
export const aiUsage = pgTable(
  'ai_usage',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    jobRunId: integer('job_run_id'),
    feature: text('feature').$type<AiFeature>().notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cachedTokens: integer('cached_tokens').notNull().default(0),
    batch: boolean('batch').notNull().default(false),
    costUsd: real('cost_usd'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    createdIdx: index('ai_usage_created_idx').on(table.createdAt),
  }),
)

export type AiFeature =
  | 'pipeline_artists'
  | 'pipeline_tracks'
  | 'quick_discover'
  | 'album_resolve'
  | 'mood'
  | 'playlist'
  | 'taste_title'
  | 'embedding'
  | 'other'

export type RecommendationOutcome = 'keeper' | 'tried' | 'unplayed'

export type LearnedWeights = {
  weights: ScoringWeights
  samples: number
  fittedAt: string
}

export type PlaylistConfig = {
  size: number // default 25
  genre?: string // for genre_focus strategy
  mood?: string // for mood_mix strategy
  presetKey?: string // for seasonal strategy -- see core/playlists/seasonal-presets.ts
  // for seasonal strategy -- per-row override of the preset's built-in
  // default calendar window, falls back to it when absent
  windowOverride?: { startMonth: number; startDay: number; endMonth: number; endDay: number }
  prompt?: string // for ai_prompt strategy -- free-text description of the desired playlist
  // for ai_prompt strategy -- optionally blend the listener's Plex play
  // history in as additional context for album selection
  useListeningHistory?: boolean
  // for ai_prompt strategy -- mediasage-style filter-first scoping, applied
  // to the library candidate pool before the AI ever sees it (see
  // core/playlists/library-filter.ts). Both are OR-matched (any one of the
  // selected genres/decades); decadeFilters holds decade start years (1990 =
  // 90s) -- empty/unset means every decade is available.
  genreFilters?: string[]
  decadeFilters?: number[]
  excludeLiveVersions?: boolean
  // 'shuffle' opts one playlist out of DJ ordering (policy.sequencing).
  order?: 'dj' | 'shuffle'
  trackSourcePriority: ('local' | 'spotify' | 'deezer')[]
  // for import strategy -- mirrors an exact external playlist into Plex
  // (core/playlists/external-import.ts), re-fetched fresh on each regenerate
  importSource?: 'spotify' | 'deezer' | 'youtube_music' | 'apple_music'
  importPlaylistId?: string
  importPlaylistName?: string
  // for daily_mix strategy -- which of the DAILY_MIX_COUNT genre buckets
  // (core/playlists/daily-mix.ts) this row renders; each bucket is its own
  // playlists row, mirroring how each seasonal preset gets its own row.
  mixIndex?: number
  // for seasonal strategy -- the listener's own edits, kept across every
  // regeneration: songs they removed never come back, songs they added
  // always stay (see core/playlists/seasonal-generator.ts).
  excludedTracks?: Array<{ artistName: string; trackName: string }>
  pinnedTracks?: Array<{ artistName: string; trackName: string; localPath?: string | null }>
  // for seasonal strategy -- the next-best seasonal candidates from the last
  // generation, offered as replacements when a song is removed.
  seasonalCandidates?: Array<{
    artistName: string
    trackName: string
    localPath: string
    reason: string
    score: number
  }>
}

export type PlaylistStrategy =
  | 'weekly_digest'
  | 'genre_focus'
  | 'mood_mix'
  | 'rediscover'
  | 'seasonal'
  | 'import'
  | 'ai_prompt'
  | 'daily_mix'

export type Preferences = {
  scheduleCron: string
  scoreThreshold: number
  scoringWeights: {
    consensus: number
    similarity: number
    genreOverlap: number
    aiConfidence: number
    feedbackBoost: number
    popularity: number
    /** Embedding similarity to the user's library (core/embeddings). Absent = 0. */
    semantic?: number
  }
  rejectionCooldownDays: number
  /** Most undecided Discover picks at once; scans only refill up to it. */
  maxPendingRecommendations: number
  /** Undecided picks leave Discover after this many days (they can come back later). */
  pendingExpiryDays: number
  topArtistsLimit: number
  librarySeedRatio: number // 0-1: fraction of seed artists from the library
  webhookUrl?: string
  channels?: NotificationChannel[]
  digestCron?: string // cron string for the periodic digest webhook; absent/empty = disabled
  autoApproveEnabled?: boolean
  autoApproveThreshold?: number // 0-1: minimum score to auto-approve
  autoApproveMonitorOption?: 'recommended' | 'all' | 'new' | 'none' // 'none' is legacy, treated as 'recommended'
  playlistSize?: number // default 25
  playlistSchedule?: string // cron, default '0 6 * * 1' (Monday 6am)
  dismissedHints?: string[] // for UX hints system
  fanartApiKey?: string
  metadataFallbackUrl?: string
  // Per-user opt-out for whether a connected service's plays feed the taste
  // profile. Absent/true = enabled (matches prior behavior, where any
  // connected service always contributed).
  historySourcesEnabled?: { plex?: boolean }
  // Remembers whether the Settings > Connections "what does each integration
  // do" reference table is expanded. Absent/false = collapsed.
  integrationCapabilitiesExpanded?: boolean
  // Master toggle for the seasonal-playlist category as a whole -- gates
  // whether the seasonal tick does anything at all. Individual presets keep
  // their own per-row `enabled` flag underneath this (tristate).
  seasonalPlaylistsEnabled?: boolean
  // Days a pending_review playlist waits before the review-expiry tick
  // removes it. Every strategy except ai_prompt/seasonal/daily_mix always
  // auto-pushes on success now, so this only fires as a fallback when a
  // push attempt itself fails (e.g. Plex unreachable); ai_prompt never
  // expires regardless of this value (its reviewExpiresAt is always null).
  reviewWindowDays?: number
  // Dashboard cards the user has manually collapsed (by section id, e.g.
  // 'dashboard-recently-approved') -- absent/not-listed = expanded.
  collapsedDashboardSections?: string[]
  // Score with the weights fitted to this user's listening outcomes
  // (users.learned_weights) instead of scoringWeights, once enough outcomes
  // exist. Absent/false = manual weights.
  autoTuneWeights?: boolean
  // Global (admin) AI spend controls -- see core/providers/budget.ts.
  // Absent/0 budget = no cap. Overrides replace the built-in price for a
  // model id (core/providers/pricing.ts), in USD per 1M tokens.
  aiMonthlyBudgetUsd?: number
  // Scheduled scans use the provider's batch API (about half price, results
  // in minutes to hours). Interactive work never does. Absent/false = off.
  scheduledBatchMode?: boolean
  aiPricingOverrides?: Record<string, { input: number; output: number; cachedInput?: number }>
}

export type ScoringWeights = Preferences['scoringWeights']

export const DEFAULT_PREFERENCES: Preferences = {
  scheduleCron: '0 0 * * 0',
  scoreThreshold: 0.5,
  scoringWeights: {
    consensus: 0.3,
    similarity: 0.25,
    genreOverlap: 0.2,
    aiConfidence: 0.15,
    feedbackBoost: 0.1,
    popularity: 0.0,
  },
  rejectionCooldownDays: 90,
  maxPendingRecommendations: 20,
  pendingExpiryDays: 30,
  topArtistsLimit: 30,
  librarySeedRatio: 0.3,
  autoApproveEnabled: false,
  autoApproveThreshold: 0.8,
  autoApproveMonitorOption: 'recommended',
  playlistSize: 25,
  playlistSchedule: '0 6 * * 1',
  dismissedHints: [],
  seasonalPlaylistsEnabled: false,
  reviewWindowDays: 14,
  collapsedDashboardSections: [],
}

/**
 * Merge a partial/unknown preferences value with DEFAULT_PREFERENCES.
 * Handles the scoringWeights sub-object so neither level is left with
 * undefined fields when the DB row contains only a partial preference set.
 */
export function mergePreferences(raw: Partial<Preferences> | null | undefined): Preferences {
  const partial = raw ?? {}
  const merged: Preferences = {
    ...DEFAULT_PREFERENCES,
    ...partial,
    scoringWeights: {
      ...DEFAULT_PREFERENCES.scoringWeights,
      ...partial.scoringWeights,
    },
  }
  if ((!merged.channels || merged.channels.length === 0) && merged.webhookUrl) {
    merged.channels = [
      {
        id: 'legacy-webhook',
        type: 'webhook',
        enabled: true,
        events: ['batch_complete', 'digest'],
        url: merged.webhookUrl,
      },
    ]
  }
  return merged
}

export const libraryArtists = pgTable(
  'library_artists',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    // null = global (the music folder), non-null = per-user (Plex)
    source: text('source').notNull(),
    // 'filesystem' | 'plex'
    sourceArtistId: text('source_artist_id').notNull(),
    name: text('name').notNull(),
    nameNormalized: text('name_normalized').notNull(),
    mbid: uuid('mbid'),
    // null when reconciliation failed; dedup query uses `WHERE mbid IS NOT NULL`
    matchMethod: text('match_method'),
    // 'mbid' | 'name_exact' | 'name_anchored' | 'name_disambiguated' | null
    matchConfidence: real('match_confidence'),
    genres: text('genres').array(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).defaultNow().notNull(),
    // gap-fill rotation cursor: least-recently-checked artists first; null = never checked
    lastGapCheckAt: timestamp('last_gap_check_at', { withTimezone: true }),
  },
  (table) => ({
    naturalKey: uniqueIndex('library_artists_natural_key_idx').on(
      table.userId,
      table.source,
      table.sourceArtistId,
    ),
    dedupIdx: index('library_artists_dedup_idx').on(table.userId, table.mbid),
    nameIdx: index('library_artists_name_idx').on(table.userId, table.nameNormalized),
    // Music-folder rows are shared (user_id null) and looked up by mbid /
    // joined by source artist id without a user filter.
    sourceMbidIdx: index('library_artists_source_mbid_idx').on(table.source, table.mbid),
    sourceArtistIdx: index('library_artists_source_artist_idx').on(
      table.source,
      table.sourceArtistId,
    ),
  }),
)

export const libraryAlbums = pgTable(
  'library_albums',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    sourceAlbumId: text('source_album_id').notNull(),
    sourceArtistId: text('source_artist_id').notNull(),
    title: text('title').notNull(),
    titleNormalized: text('title_normalized').notNull(),
    albumMbid: uuid('album_mbid'),
    artistMbid: uuid('artist_mbid'),
    releaseYear: integer('release_year'),
    primaryType: text('primary_type'),
    matchMethod: text('match_method'),
    matchConfidence: real('match_confidence'),
    syncedAt: timestamp('synced_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    naturalKey: uniqueIndex('library_albums_natural_key_idx').on(
      table.userId,
      table.source,
      table.sourceAlbumId,
    ),
    artistLookup: index('library_albums_artist_idx').on(table.userId, table.artistMbid),
    // Owned-album checks filter by album/artist mbid across users.
    albumMbidIdx: index('library_albums_album_mbid_idx').on(table.albumMbid),
    artistMbidIdx: index('library_albums_artist_mbid_idx').on(table.artistMbid),
    sourceArtistIdx: index('library_albums_source_artist_idx').on(
      table.source,
      table.sourceArtistId,
    ),
  }),
)

export const libraryMatchOverrides = pgTable(
  'library_match_overrides',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    sourceArtistId: text('source_artist_id').notNull(),
    correctMbid: uuid('correct_mbid'),
    // null means "this row has no MB equivalent, leave unreconciled forever"
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    naturalKey: uniqueIndex('library_match_overrides_natural_key_idx').on(
      table.userId,
      table.source,
      table.sourceArtistId,
    ),
  }),
)

export const libraryAlbumMatchOverrides = pgTable(
  'library_album_match_overrides',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    sourceAlbumId: text('source_album_id').notNull(),
    correctAlbumMbid: uuid('correct_album_mbid'),
    // null means "treat this source album as intentionally unmatched"
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    naturalKey: uniqueIndex('library_album_match_overrides_natural_key_idx').on(
      table.userId,
      table.source,
      table.sourceAlbumId,
    ),
  }),
)

export type LibrarySyncCounts = {
  total: number
  matchedMbid: number
  matchedNameExact: number
  matchedNameAnchored: number
  matchedDisambiguated: number
  unreconciledAmbiguous: number
  unreconciledNoCandidate: number
  cacheHits: number
  mbApiCalls: number
  /** MB API calls that threw (5xx, timeout, network). Artists/albums degrade to unreconciled. */
  mbApiCallsFailed?: number
  estimatedSecondsRemaining?: number
  albumsSynced?: number
}

export const librarySyncState = pgTable(
  'library_sync_state',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    lastSyncStartedAt: timestamp('last_sync_started_at', { withTimezone: true }),
    lastSyncCompletedAt: timestamp('last_sync_completed_at', { withTimezone: true }),
    lastSyncStatus: text('last_sync_status'),
    // 'running' | 'completed' | 'failed'
    lastSyncError: text('last_sync_error'),
    lastSyncCounts: jsonb('last_sync_counts').$type<LibrarySyncCounts>(),
  },
  (table) => ({
    naturalKey: uniqueIndex('library_sync_state_natural_key_idx').on(table.userId, table.source),
  }),
)

export const recordingArtistCache = pgTable('recording_artist_cache', {
  recordingMbid: uuid('recording_mbid').primaryKey(),
  artistMbid: uuid('artist_mbid').notNull(),
  artistName: text('artist_name').notNull(),
  cachedAt: timestamp('cached_at', { withTimezone: true }).defaultNow().notNull(),
})

// Caches playlist-import's MusicBrainz track -> original-release-group
// resolution (see index.ts's autoRequestMissingPlaylistTracks /
// pickBestReleaseGroup), keyed by (artistName, trackName) as reported by the
// source playlist rather than by recording MBID -- that's the actual lookup
// key callers have on hand, and resolving it took up to 1 search + several
// candidate lookups against MusicBrainz's shared rate limit. A still-missing
// track gets re-resolved on every playlist resync without this cache, which
// measured at several minutes for one ~30-track playlist. releaseGroupMbid
// is nullable: MusicBrainz not having a usable original release for a track
// is itself worth caching, so a permanently-unresolvable classic (e.g. one
// only ever released on a soundtrack/compilation) doesn't get retried from
// scratch every sync either.
export const trackAlbumResolutionCache = pgTable(
  'track_album_resolution_cache',
  {
    id: serial('id').primaryKey(),
    artistName: text('artist_name').notNull(),
    trackName: text('track_name').notNull(),
    releaseGroupMbid: uuid('release_group_mbid'),
    // MusicBrainz artist MBID for the resolved release-group's credited
    // artist. Nullable: rows written before this
    // column existed, and negative-cache rows (no resolvable release-group),
    // legitimately have no artist to record.
    artistMbid: uuid('artist_mbid'),
    albumTitle: text('album_title'),
    cachedAt: timestamp('cached_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    naturalKey: uniqueIndex('track_album_resolution_cache_key_idx').on(
      table.artistName,
      table.trackName,
    ),
  }),
)

export const artistBlocks = pgTable(
  'artist_blocks',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    reason: text('reason'),
    reasonText: text('reason_text'),
    source: text('source').notNull().default('rejection'),
    blockedAt: timestamp('blocked_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    userArtistUnique: uniqueIndex('artist_blocks_user_artist_idx').on(table.userId, table.artistId),
    userIdx: index('artist_blocks_user_idx').on(table.userId),
    artistIdx: index('artist_blocks_artist_idx').on(table.artistId),
  }),
)

export const albumBlocks = pgTable(
  'album_blocks',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    releaseGroupMbid: text('release_group_mbid').notNull(),
    reason: text('reason'),
    reasonText: text('reason_text'),
    source: text('source').notNull().default('rejection'),
    blockedAt: timestamp('blocked_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    userReleaseGroupUnique: uniqueIndex('album_blocks_user_release_group_idx').on(
      table.userId,
      table.releaseGroupMbid,
    ),
    userIdx: index('album_blocks_user_idx').on(table.userId),
    artistIdx: index('album_blocks_artist_idx').on(table.artistId),
  }),
)

// Built-in downloader queue (core/acquire): one row per album or single-track
// fetch, persisted so in-flight work survives restarts. A worker advances
// status: queued -> searching -> downloading -> importing -> imported, or ends
// at not_found (nothing within the quality range; retried later at
// next_attempt_at) / failed (error; retried with backoff until attempts run out).
export const downloads = pgTable(
  'downloads',
  {
    id: serial('id').primaryKey(),
    kind: text('kind').notNull(), // 'album' | 'track'
    status: text('status').notNull().default('queued'),
    requestId: integer('request_id').references(() => requests.id, { onDelete: 'set null' }),
    // Playlist to re-push to Plex once this lands (missing-track imports).
    playlistId: integer('playlist_id').references(() => playlists.id, { onDelete: 'set null' }),
    artistName: text('artist_name').notNull(),
    // Track title for kind = 'track', album title for kind = 'album'.
    title: text('title').notNull(),
    albumTitle: text('album_title'),
    // The song that triggered an album fetch -- the album must contain it.
    wantedTrackTitle: text('wanted_track_title'),
    isrc: text('isrc'),
    upc: text('upc'),
    durationMs: integer('duration_ms'),
    releaseDate: text('release_date'),
    // Catalog answer this fetch was planned from (provider + ids + tracklist).
    catalog: jsonb('catalog').$type<Record<string, unknown>>(),
    // Chosen source/candidate and the quality tier it was picked at.
    source: text('source'),
    candidate: jsonb('candidate').$type<Record<string, unknown>>(),
    qualityTier: text('quality_tier'),
    progress: integer('progress'), // 0-100 while downloading
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    error: text('error'),
    // Library paths written by the import step.
    files: jsonb('files').$type<string[]>(),
    // Candidates that already failed for this download (source:identity),
    // skipped on every retry so it moves on to different peers/files.
    blocklist: jsonb('blocklist').$type<string[]>(),
    // An album fetch that imported only part of the album queues the
    // remaining songs as singles, linked back to it.
    parentId: integer('parent_id').references((): AnyPgColumn => downloads.id, {
      onDelete: 'set null',
    }),
    // Who asked (album/artist requests and recommendation approvals), so
    // they see it on their Requests page.
    requestedByUserId: integer('requested_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // An upgrade: the library file this download replaces once it imports.
    replacesPath: text('replaces_path'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => ({
    statusNextIdx: index('downloads_status_next_idx').on(table.status, table.nextAttemptAt),
    isrcIdx: index('downloads_isrc_idx').on(table.isrc),
    upcIdx: index('downloads_upc_idx').on(table.upc),
    requestIdx: index('downloads_request_idx').on(table.requestId),
  }),
)

// One row per audio file in the music library that DJ Llama knows about --
// written by the downloader's import step now, and by the phase 2 disk scan.
// Keyed by path; ISRC + normalized artist/title/duration power the "already
// own this song?" check that keeps duplicates out.
export const libraryTracks = pgTable(
  'library_tracks',
  {
    id: serial('id').primaryKey(),
    path: text('path').notNull(),
    artistName: text('artist_name').notNull(),
    albumArtist: text('album_artist'),
    albumTitle: text('album_title'),
    title: text('title').notNull(),
    // normalize()d "artist::title" for duplicate checks without re-normalizing.
    matchKey: text('match_key').notNull(),
    trackNumber: integer('track_number'),
    discNumber: integer('disc_number'),
    durationMs: integer('duration_ms'),
    isrc: text('isrc'),
    codec: text('codec'),
    bitrateKbps: integer('bitrate_kbps'),
    bitDepth: integer('bit_depth'),
    qualityTier: text('quality_tier'),
    source: text('source'), // 'deezer' | 'soulseek' | 'youtube' | 'usenet' | 'scan'
    downloadId: integer('download_id').references(() => downloads.id, { onDelete: 'set null' }),
    fileMtime: timestamp('file_mtime', { withTimezone: true }),
    // From the file's MusicBrainz tags (Picard and DJ Llama write them).
    artistMbid: uuid('artist_mbid'),
    albumArtistMbid: uuid('album_artist_mbid'),
    releaseGroupMbid: uuid('release_group_mbid'),
    releaseYear: integer('release_year'),
    // MusicBrainz album type tag: album / single / ep / compilation / live.
    releaseType: text('release_type'),
    genre: text('genre'),
    // Labelled lossless but its spectrum says it was made from an MP3.
    suspectTranscode: boolean('suspect_transcode'),
    // Last time an upgrade search ran for this file (null = never).
    upgradeCheckedAt: timestamp('upgrade_checked_at', { withTimezone: true }),
    // The file can't be found, but wasn't deleted either (a drive offline).
    missingSince: timestamp('missing_since', { withTimezone: true }),
    // Plex has had this file: only then can it say the song was deleted.
    plexSeenAt: timestamp('plex_seen_at', { withTimezone: true }),
    // Missing, and Plex has no record of it any more (first time it was asked).
    plexGoneAt: timestamp('plex_gone_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    pathIdx: uniqueIndex('library_tracks_path_idx').on(table.path),
    isrcIdx: index('library_tracks_isrc_idx').on(table.isrc),
    matchKeyIdx: index('library_tracks_match_key_idx').on(table.matchKey),
    releaseGroupIdx: index('library_tracks_release_group_idx').on(table.releaseGroupMbid),
  }),
)

// Artists approved with "new releases only": checked weekly, and anything
// released after followedAt is fetched as an album.
/** What a followed artist's new release does. */
export type NewReleaseMode = 'auto' | 'ask'

export const followedArtists = pgTable(
  'followed_artists',
  {
    id: serial('id').primaryKey(),
    // MusicBrainz id when known; follows started from Search name a
    // catalog artist instead ("apple:123"). artistKey is whichever is set.
    artistMbid: uuid('artist_mbid'),
    artistKey: text('artist_key').notNull(),
    artistName: text('artist_name').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    followedAt: timestamp('followed_at', { withTimezone: true }).defaultNow().notNull(),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    // What a new release does: 'auto' downloads it, 'ask' makes a request
    // waiting for an admin's OK. Changeable any time in Settings > Downloader;
    // unfollowing stops it.
    newReleases: text('new_releases').$type<NewReleaseMode>().notNull().default('auto'),
    // When the follow's catalog id was last looked up (core/migrate/catalog-ids.ts).
    catalogCheckedAt: timestamp('catalog_checked_at', { withTimezone: true }),
  },
  (table) => ({
    artistIdx: uniqueIndex('followed_artists_key_idx').on(table.artistKey),
  }),
)

// Answers from Apple Music / Deezer / YouTube Music, so the same lookup isn't
// sent again while still fresh (core/catalog/cache.ts). Keyed by service +
// request path.
export const catalogCache = pgTable(
  'catalog_cache',
  {
    key: text('key').primaryKey(),
    body: jsonb('body').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    expiresIdx: index('catalog_cache_expires_idx').on(table.expiresAt),
  }),
)

// Duplicate sets an admin chose to keep as they are (Library > Duplicates).
// A set stays ignored while every copy in it is listed here, so one more copy
// brings it back for review.
export const duplicateIgnores = pgTable('duplicate_ignores', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  artistName: text('artist_name').notNull(),
  paths: jsonb('paths').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
})

// Duplicate copies moved out of the library, restorable until purgeAt
// (core/library/duplicates-service.ts).
// Songs deleted here or in Plex: nothing automatic downloads them again until
// someone asks for them.
export const unmonitoredSongs = pgTable(
  'unmonitored_songs',
  {
    id: serial('id').primaryKey(),
    path: text('path').notNull(),
    artistName: text('artist_name').notNull(),
    albumArtist: text('album_artist'),
    albumTitle: text('album_title'),
    title: text('title').notNull(),
    matchKey: text('match_key').notNull(),
    isrc: text('isrc'),
    durationMs: integer('duration_ms'),
    trackNumber: integer('track_number'),
    discNumber: integer('disc_number'),
    releaseYear: integer('release_year'),
    releaseType: text('release_type'),
    releaseGroupMbid: uuid('release_group_mbid'),
    albumArtistMbid: uuid('album_artist_mbid'),
    reason: text('reason').$type<'deleted' | 'plex'>().notNull(),
    removedAt: timestamp('removed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    pathIdx: uniqueIndex('unmonitored_songs_path_idx').on(table.path),
    matchKeyIdx: index('unmonitored_songs_match_key_idx').on(table.matchKey),
    isrcIdx: index('unmonitored_songs_isrc_idx').on(table.isrc),
  }),
)

export const libraryTrash = pgTable(
  'library_trash',
  {
    id: serial('id').primaryKey(),
    originalPath: text('original_path').notNull(),
    trashPath: text('trash_path').notNull(),
    // The library_tracks row, put back on restore.
    track: jsonb('track').$type<Record<string, unknown>>().notNull(),
    masterPath: text('master_path').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    trashedAt: timestamp('trashed_at', { withTimezone: true }).defaultNow().notNull(),
    purgeAt: timestamp('purge_at', { withTimezone: true }).notNull(),
  },
  (table) => ({
    purgeIdx: index('library_trash_purge_idx').on(table.purgeAt),
  }),
)
