import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getTableColumns, getTableName, sql } from 'drizzle-orm'
import type { AnyPgColumn, AnyPgTable } from 'drizzle-orm/pg-core'
import {
  getKeyFingerprint,
  SENSITIVE_OAUTH,
  SENSITIVE_SETTINGS,
  SENSITIVE_USER_CONNECTIONS,
} from '@/core/crypto'
import { invalidateSettingsCache } from '@/db/queries/settings'
import {
  albumBlocks,
  artistBlocks,
  artistGenreAliases,
  artistMetadata,
  artists,
  followedArtists,
  genres,
  jobRuns,
  libraryAlbumMatchOverrides,
  libraryAlbums,
  libraryArtists,
  libraryHealthState,
  libraryMatchOverrides,
  librarySyncState,
  oauthTokens,
  playlists,
  playlistTracks,
  recommendationBatches,
  recommendations,
  recordingArtistCache,
  requests,
  settings,
  subscriptions,
  users,
} from '@/db/schema'
import type {
  BackupData,
  BackupFile,
  BackupOptions,
  OpsDb,
  RestoreOptions,
  RestoreResult,
} from './types'

type BackupTable =
  | typeof albumBlocks
  | typeof artistBlocks
  | typeof artistGenreAliases
  | typeof artistMetadata
  | typeof artists
  | typeof genres
  | typeof jobRuns
  | typeof libraryAlbumMatchOverrides
  | typeof libraryAlbums
  | typeof libraryArtists
  | typeof libraryHealthState
  | typeof libraryMatchOverrides
  | typeof librarySyncState
  | typeof oauthTokens
  | typeof playlists
  | typeof playlistTracks
  | typeof recommendationBatches
  | typeof recommendations
  | typeof recordingArtistCache
  | typeof settings
  | typeof subscriptions
  | typeof users
  | typeof requests
  | typeof followedArtists

export type DatabaseCopyMismatch = {
  table: string
  source: number
  target: number
  contentDiffers?: boolean
}

export type DatabaseCopyResult = {
  tablesRestored: Record<string, number>
  mismatches: DatabaseCopyMismatch[]
}

function getAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8'))
    return pkg.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

// Postgres SQLSTATE for "column does not exist".
const UNDEFINED_COLUMN = '42703'

function isUndefinedColumnError(err: unknown): boolean {
  // Drizzle wraps the underlying driver error ("column ... does not exist",
  // with the SQLSTATE on `.code`) in an outer "Failed query" error and chains
  // it via the standard `Error.cause`, so the code isn't on `err` directly.
  let current: unknown = err
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== 'object') return false
    if ((current as { code?: string }).code === UNDEFINED_COLUMN) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

async function getExistingColumnNames(
  db: Pick<OpsDb, 'execute'>,
  tableName: string,
): Promise<Set<string>> {
  const result = await db.execute(
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${tableName}`,
  )
  const rows = (result as unknown as { rows: Array<{ column_name: string }> }).rows
  return new Set(rows.map((r) => r.column_name))
}

async function selectAll(
  db: Pick<OpsDb, 'select' | 'execute'>,
  table: BackupTable,
): Promise<Record<string, unknown>[]> {
  try {
    return (await db.select().from(table as AnyPgTable)) as unknown as Record<string, unknown>[]
  } catch (err) {
    // The pre-migrate auto-backup runs against the database *before* pending
    // migrations are applied, but reads the live (already-updated) code's
    // schema objects -- so a migration that adds/renames a column makes this
    // select ask for a column the DB doesn't have yet. Rather than failing
    // the whole backup, fall back to only the columns that actually exist
    // right now so older tables still get backed up.
    if (!isUndefinedColumnError(err)) throw err

    const existing = await getExistingColumnNames(db, getTableName(table))
    const columns = getTableColumns(table) as Record<string, AnyPgColumn>
    const selection: Record<string, AnyPgColumn> = {}
    for (const [jsKey, col] of Object.entries(columns)) {
      if (existing.has(col.name)) selection[jsKey] = col
    }
    if (Object.keys(selection).length === 0) return []

    return db.select(selection).from(table as AnyPgTable) as unknown as Record<string, unknown>[]
  }
}

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

function tableHash(rows: Record<string, unknown>[]): string {
  const canonicalRows = rows.map((row) => JSON.stringify(canonical(row))).sort()
  return createHash('sha256').update(canonicalRows.join('\n')).digest('hex')
}

export async function createBackup(
  db: Pick<OpsDb, 'select' | 'execute'>,
  options: BackupOptions = {},
): Promise<BackupFile> {
  const { includeCaches = false, full = false } = options

  const settingsRows = await selectAll(db, settings)
  const userRows = await selectAll(db, users)
  const oauthRows = await selectAll(db, oauthTokens)
  const subRows = await selectAll(db, subscriptions)
  const jobRunRows = await selectAll(db, jobRuns)
  const batchRows = await selectAll(db, recommendationBatches)
  const recRows = await selectAll(db, recommendations)
  const playlistRows = await selectAll(db, playlists)
  const trackRows = await selectAll(db, playlistTracks)
  const blockRows = await selectAll(db, artistBlocks)
  const requestRows = await selectAll(db, requests)
  const followRows = await selectAll(db, followedArtists)

  const backup: BackupFile = {
    version: 1,
    appVersion: getAppVersion(),
    createdAt: new Date().toISOString(),
    encryptionKeyHash: getKeyFingerprint(),
    includesCaches: includeCaches,
    data: {
      settings: settingsRows,
      users: userRows,
      oauthTokens: oauthRows,
      subscriptions: subRows,
      jobRuns: jobRunRows,
      recommendationBatches: batchRows,
      recommendations: recRows,
      playlists: playlistRows,
      playlistTracks: trackRows,
      artistBlocks: blockRows,
      requests: requestRows,
      followedArtists: followRows,
    },
  }

  if (includeCaches) {
    backup.data.artists = await selectAll(db, artists)
    backup.data.artistGenreAliases = await selectAll(db, artistGenreAliases)
    backup.data.genres = await selectAll(db, genres)
    backup.data.artistMetadata = await selectAll(db, artistMetadata)
  }

  if (full) {
    backup.data.albumBlocks = await selectAll(db, albumBlocks)
    backup.data.libraryArtists = await selectAll(db, libraryArtists)
    backup.data.libraryAlbums = await selectAll(db, libraryAlbums)
    backup.data.librarySyncState = await selectAll(db, librarySyncState)
    backup.data.libraryMatchOverrides = await selectAll(db, libraryMatchOverrides)
    backup.data.libraryAlbumMatchOverrides = await selectAll(db, libraryAlbumMatchOverrides)
    backup.data.libraryHealthState = await selectAll(db, libraryHealthState)
    backup.data.recordingArtistCache = await selectAll(db, recordingArtistCache)
  }

  return backup
}

// ── Restore ────────────────────────────────────

// Flags for the detectEncryptionMismatch warning. Entries may be top-level
// column names (e.g. 'aiApiKey') or nested jsonb paths in dotted form
// (e.g. 'preferences.fanartApiKey'). The detector only uses these labels for
// the surfaced error message, so dotted paths are a pure string contract.
const ENCRYPTED_FIELD_MAP: Record<string, readonly string[]> = {
  settings: [...SENSITIVE_SETTINGS, 'preferences.fanartApiKey'],
  users: SENSITIVE_USER_CONNECTIONS,
  oauthTokens: SENSITIVE_OAUTH,
}

function filterToSchemaColumns<TTable extends BackupTable>(
  table: TTable,
  row: Record<string, unknown>,
): Partial<TTable['$inferInsert']> {
  const columns = getTableColumns(table)
  const filtered: Record<string, unknown> = {}
  for (const [key, col] of Object.entries(columns) as [string, { dataType: string }][]) {
    if (!(key in row)) continue
    const value = row[key]
    // JSON.parse turns Date objects into ISO strings; drizzle needs Date objects for timestamps
    if (col.dataType === 'date' && typeof value === 'string') {
      filtered[key] = new Date(value)
    } else {
      filtered[key] = value
    }
  }
  return filtered as Partial<TTable['$inferInsert']>
}

// Backups from before artist keys (migration 0107) name the artist key
// `mbid`; it was a MusicBrainz id unless it was a DJ Llama (version 5) id.
const MB_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function legacyArtistKey(row: Record<string, unknown>): Record<string, unknown> {
  if (row.artistKey !== undefined || typeof row.mbid !== 'string') return row
  const { mbid, ...rest } = row
  return { ...rest, artistKey: mbid, ...(MB_V4.test(mbid) ? { musicbrainzId: mbid } : {}) }
}
function legacyAliasKey(row: Record<string, unknown>): Record<string, unknown> {
  if (row.artistKey !== undefined || typeof row.mbid !== 'string') return row
  const { mbid, ...rest } = row
  return { ...rest, artistKey: mbid }
}

function getDefaultConflictTarget<TTable extends BackupTable>(table: TTable): AnyPgColumn {
  const columns = getTableColumns(table) as Record<string, AnyPgColumn | undefined>
  return columns.id as AnyPgColumn
}

type RestoreTx = Parameters<Parameters<OpsDb['transaction']>[0]>[0]

type RestoreSpec<TTable extends BackupTable> = {
  key: keyof BackupFile['data']
  table: TTable
  clear: (tx: RestoreTx) => Promise<void>
  restore: (tx: RestoreTx, rows: Record<string, unknown>[]) => Promise<void>
  resetSequence: (tx: RestoreTx) => Promise<void>
}

function createRestoreSpec<TTable extends BackupTable>(
  key: keyof BackupFile['data'],
  table: TTable,
  conflictTarget?: AnyPgColumn | AnyPgColumn[],
  sortRows?: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
): RestoreSpec<TTable> {
  return {
    key,
    table,
    async clear(tx) {
      await tx.delete(table)
    },
    async restore(tx, rows) {
      if (rows.length === 0) return
      const target = conflictTarget ?? getDefaultConflictTarget(table)
      const columns = getTableColumns(table)
      // Build an excluded.* set clause once per table so the batched upsert
      // copies every inserted value onto existing rows. Drop `id` so the
      // original primary key is not overwritten with itself (harmless, but
      // noisier EXPLAIN output).
      const setClause: Record<string, ReturnType<typeof sql>> = {}
      for (const [jsName, col] of Object.entries(columns) as [string, AnyPgColumn][]) {
        if (jsName === 'id') continue
        setClause[jsName] = sql.raw(`excluded.${col.name}`)
      }
      const upgraded =
        key === 'artists'
          ? rows.map(legacyArtistKey)
          : key === 'artistGenreAliases'
            ? rows.map(legacyAliasKey)
            : rows
      const orderedRows = sortRows ? sortRows(upgraded) : upgraded
      const safeRows = orderedRows.map((row) => filterToSchemaColumns(table, row))
      // Postgres caps bind parameters at 65535. Keep chunks well below that:
      // assume up to ~30 cols per row, so 1000 rows = ~30k params with headroom.
      const CHUNK = 1000
      for (let i = 0; i < safeRows.length; i += CHUNK) {
        const chunk = safeRows.slice(i, i + CHUNK)
        await tx
          .insert(table)
          .values(chunk as never)
          .onConflictDoUpdate({ target, set: setClause as never })
      }
    },
    async resetSequence(tx) {
      const columns = getTableColumns(table) as Record<string, AnyPgColumn | undefined>
      const idColumn = columns.id
      if (!idColumn) return

      await tx.execute(sql`
        SELECT setval(
          pg_get_serial_sequence(${`public.${getTableName(table)}`}, 'id'),
          COALESCE((SELECT MAX(${idColumn}) FROM ${table}), 0) + 1,
          false
        )
      `)
    },
  }
}

// Topo-sort genres so parents always precede their children during restore.
// Handles arbitrary depth. A cycle (which real genre data never has) emits in a
// stable order and surfaces as a clean FK error at restore, not a stack overflow.
function sortGenresParentsFirst(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const idMap = new Map<number, Record<string, unknown>>(rows.map((r) => [r.id as number, r]))
  const result: Record<string, unknown>[] = []
  const visited = new Set<number>()

  function visit(row: Record<string, unknown>) {
    const id = row.id as number
    if (visited.has(id)) return
    visited.add(id) // mark before recursing so a cycle terminates instead of overflowing
    const parentId = row.parentGenreId as number | null | undefined
    if (parentId != null) {
      const parentRow = idMap.get(parentId)
      if (parentRow) visit(parentRow)
    }
    result.push(row)
  }

  for (const row of rows) {
    visit(row)
  }
  return result
}

// Table restore order respects FK dependencies
const RESTORE_ORDER = [
  createRestoreSpec('settings', settings, settings.id),
  createRestoreSpec('users', users),
  createRestoreSpec('artists', artists, artists.artistKey),
  createRestoreSpec('artistGenreAliases', artistGenreAliases, [
    artistGenreAliases.source,
    artistGenreAliases.nameNormalized,
  ]),
  createRestoreSpec('genres', genres, genres.slug, sortGenresParentsFirst),
  createRestoreSpec('artistMetadata', artistMetadata, artistMetadata.nameNormalized),
  createRestoreSpec('libraryHealthState', libraryHealthState),
  createRestoreSpec(
    'recordingArtistCache',
    recordingArtistCache,
    recordingArtistCache.recordingMbid,
  ),
  createRestoreSpec('oauthTokens', oauthTokens),
  createRestoreSpec('subscriptions', subscriptions),
  createRestoreSpec('playlists', playlists),
  createRestoreSpec('recommendationBatches', recommendationBatches),
  createRestoreSpec('jobRuns', jobRuns),
  createRestoreSpec('recommendations', recommendations),
  createRestoreSpec('playlistTracks', playlistTracks),
  createRestoreSpec('artistBlocks', artistBlocks),
  // After users and playlists (requests reference both).
  createRestoreSpec('requests', requests),
  createRestoreSpec('followedArtists', followedArtists),
  createRestoreSpec('albumBlocks', albumBlocks),
  createRestoreSpec('libraryArtists', libraryArtists),
  createRestoreSpec('libraryAlbums', libraryAlbums),
  createRestoreSpec('librarySyncState', librarySyncState),
  createRestoreSpec('libraryMatchOverrides', libraryMatchOverrides),
  createRestoreSpec('libraryAlbumMatchOverrides', libraryAlbumMatchOverrides),
] as const

// Map from backup data key to the table object for external consumers
export const BACKUP_TABLE_BY_KEY = Object.fromEntries(
  RESTORE_ORDER.map((spec) => [spec.key as keyof BackupData, spec.table]),
) as Partial<Record<keyof BackupData, AnyPgTable>>

export async function copyDatabaseTables(
  source: Pick<OpsDb, 'select' | 'execute'>,
  target: OpsDb,
): Promise<DatabaseCopyResult> {
  const tablesRestored: Record<string, number> = {}
  const mismatches: DatabaseCopyMismatch[] = []

  await target.transaction(async (tx) => {
    for (const spec of [...RESTORE_ORDER].reverse()) {
      await spec.clear(tx)
    }

    for (const spec of RESTORE_ORDER) {
      const sourceRows = await selectAll(source, spec.table)
      await spec.restore(tx, sourceRows)
      await spec.resetSequence(tx)
      tablesRestored[spec.key] = sourceRows.length

      const countResult = await tx.execute(
        sql`select count(*)::int n from ${sql.identifier(getTableName(spec.table))}`,
      )
      const targetCount = (countResult as unknown as { rows: { n: number }[] }).rows[0]?.n ?? 0
      if (targetCount !== sourceRows.length) {
        mismatches.push({ table: spec.key, source: sourceRows.length, target: targetCount })
        continue
      }

      const targetRows = await selectAll(tx, spec.table)
      if (tableHash(sourceRows) !== tableHash(targetRows)) {
        mismatches.push({
          table: spec.key,
          source: sourceRows.length,
          target: targetCount,
          contentDiffers: true,
        })
      }
    }
  })

  return { tablesRestored, mismatches }
}

function detectEncryptionMismatch(backup: BackupFile): { mismatch: boolean; fields: string[] } {
  const currentFp = getKeyFingerprint()
  const backupFp = backup.encryptionKeyHash

  if (!backupFp && !currentFp) return { mismatch: false, fields: [] }
  if (backupFp !== currentFp) {
    const fields: string[] = []
    for (const [tableKey, sensitiveFields] of Object.entries(ENCRYPTED_FIELD_MAP)) {
      const rows = backup.data[tableKey as keyof BackupFile['data']]
      if (rows && Array.isArray(rows) && rows.length > 0) {
        for (const field of sensitiveFields) {
          fields.push(`${tableKey}.${field}`)
        }
      }
    }
    return { mismatch: true, fields }
  }
  return { mismatch: false, fields: [] }
}

export async function restoreBackup(
  db: OpsDb,
  backup: BackupFile,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  if (backup.version !== 1) {
    throw new Error(`Unsupported backup version: ${backup.version}`)
  }

  const warnings: string[] = []
  const legacyOidcTokenCount = Array.isArray(backup.data.oidcTokens)
    ? backup.data.oidcTokens.length
    : 0
  if (legacyOidcTokenCount > 0) {
    const record = legacyOidcTokenCount === 1 ? 'record' : 'records'
    warnings.push(`Ignored ${legacyOidcTokenCount} legacy OIDC token ${record}.`)
  }

  const { mismatch, fields } = detectEncryptionMismatch(backup)

  if (mismatch && !options.force) {
    warnings.push('Encryption key mismatch. Use force=true to restore anyway.')
    return {
      tablesRestored: {},
      warnings,
      encryptionMismatch: true,
      affectedEncryptedFields: fields,
    }
  }

  const tablesRestored: Record<string, number> = {}

  // Backward compatibility: map old subscriptionRuns to jobRuns format
  const backupData = backup.data as unknown as Record<string, unknown[]>
  if (backupData.subscriptionRuns?.length && !backup.data.jobRuns?.length) {
    backup.data.jobRuns = backupData.subscriptionRuns as Record<string, unknown>[]
  }

  // Wrap in a transaction so partial failures roll back cleanly.
  // Let errors bubble up to the caller so HTTP returns 500, not 200 with
  // an empty tablesRestored map and a warning the UI may miss.
  await db.transaction(async (tx) => {
    const includedSpecs = RESTORE_ORDER.filter((spec) => Array.isArray(backup.data[spec.key]))

    for (const spec of [...includedSpecs].reverse()) {
      await spec.clear(tx)
    }

    for (const spec of RESTORE_ORDER) {
      const rows = backup.data[spec.key]
      if (!Array.isArray(rows) || rows.length === 0) continue

      await spec.restore(tx, rows)
      await spec.resetSequence(tx)
      tablesRestored[spec.key] = rows.length
    }
  })
  invalidateSettingsCache(db)

  return {
    tablesRestored,
    warnings,
    encryptionMismatch: mismatch,
    affectedEncryptedFields: mismatch ? fields : [],
  }
}
