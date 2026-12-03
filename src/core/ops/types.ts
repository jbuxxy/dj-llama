import type { Database } from '@/db'

// ── Backup ──────────────────────────────────────

export interface BackupFile {
  version: number
  appVersion: string
  createdAt: string
  encryptionKeyHash: string | null
  includesCaches: boolean
  data: BackupData
}

export interface BackupData {
  settings: Record<string, unknown>[]
  users: Record<string, unknown>[]
  oauthTokens: Record<string, unknown>[]
  oidcTokens?: Record<string, unknown>[]
  /** Older backups only (the retired Lidarr connection); ignored on restore. */
  targets?: Record<string, unknown>[]
  subscriptions: Record<string, unknown>[]
  jobRuns: Record<string, unknown>[]
  recommendationBatches: Record<string, unknown>[]
  recommendations: Record<string, unknown>[]
  playlists: Record<string, unknown>[]
  playlistTracks: Record<string, unknown>[]
  artistBlocks: Record<string, unknown>[]
  // Optional so backups made before they were included still restore.
  /** Everyone's requests and their history (lost for good in the 2026-07 incident). */
  requests?: Record<string, unknown>[]
  /** Artists followed for new releases (built-in downloader). */
  followedArtists?: Record<string, unknown>[]
  // Optional caches
  artists?: Record<string, unknown>[]
  artistGenreAliases?: Record<string, unknown>[]
  genres?: Record<string, unknown>[]
  artistMetadata?: Record<string, unknown>[]
  // Optional full-fidelity tables
  albumBlocks?: Record<string, unknown>[]
  libraryArtists?: Record<string, unknown>[]
  libraryAlbums?: Record<string, unknown>[]
  librarySyncState?: Record<string, unknown>[]
  libraryMatchOverrides?: Record<string, unknown>[]
  libraryAlbumMatchOverrides?: Record<string, unknown>[]
  libraryHealthState?: Record<string, unknown>[]
  recordingArtistCache?: Record<string, unknown>[]
}

export interface RestoreResult {
  tablesRestored: Record<string, number>
  warnings: string[]
  encryptionMismatch: boolean
  affectedEncryptedFields: string[]
}

export interface BackupOptions {
  includeCaches?: boolean
  full?: boolean
}

export interface RestoreOptions {
  force?: boolean
}

// ── Hygiene ─────────────────────────────────────

export interface HygieneResult {
  tool: string
  [key: string]: unknown
}

// ── Upgrade ─────────────────────────────────────

export interface MigrationStatus {
  currentVersion: string | null
  targetVersion: string | null
  pendingCount: number
  pendingMigrations: string[]
  lastAutoBackup: {
    filename: string
    createdAt: string
  } | null
}

export interface PreFlightResult {
  pendingCount: number
  backupPath: string | null
  backupSkipped: boolean
  backupError: string | null
}

// ── Shared ──────────────────────────────────────

export type OpsDb = Database
