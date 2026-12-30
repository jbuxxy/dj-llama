import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { and, inArray, isNotNull, isNull, like, lte, sql } from 'drizzle-orm'
import { probe } from '@/core/acquire/import'
import { tierOf } from '@/core/acquire/quality'
import { albumTitleKey } from '@/core/catalog/album-title'
import { matchKeyFor } from '@/core/catalog/match'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { cancelUpgradesOf } from '@/db/queries/duplicates'
import { dropEmptyAlbums, keepUnmonitored, monitorOwned } from '@/db/queries/unmonitored'
import { libraryTracks } from '@/db/schema'
import { isMassLoss } from './offline'

// What's actually in the music folder, read from the files themselves:
// one library_tracks row per audio file, refreshed only when a file's
// modification time changes. Picard and DJ Llama write MusicBrainz ids
// into the tags, so albums keep their release-group ids (see
// sources/filesystem.ts).

const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff?|wma|ape|wv)$/i
const PROBE_CONCURRENCY = 6
const BATCH = 200

type FileEntry = { path: string; mtimeMs: number }

// Plex must list nearly all the files that are here before what it doesn't
// list means anything (it may be mid-scan, or looking at another folder).
const PLEX_AGREES = 0.9
/** Plex must say a song is gone twice, this far apart, before it goes here too. */
export const PLEX_CONFIRM_MS = 10 * 60_000
/** With nothing missing, Plex is only asked which files it knows this often. */
const PLEX_LEARN_MS = 60 * 60_000

/** One name for a song's file whatever its type: Plex lists only one of "a.mp3" and "a.m4a". */
const stem = (p: string) => p.normalize('NFC').replace(/\.[^./]+$/, '')

/** Audio files under `dir`. What couldn't be read goes in `unread`: it isn't gone, just unknown. */
async function walk(dir: string, unread: string[], out: FileEntry[] = []): Promise<FileEntry[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
  if (!entries) {
    unread.push(dir)
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) await walk(p, unread, out)
    else if (e.isFile() && AUDIO.test(e.name)) {
      const st = await stat(p).catch(() => null)
      if (st) out.push({ path: p, mtimeMs: st.mtimeMs })
      else unread.push(p)
    }
  }
  return out
}

/** Tag lookup that ignores the spelling differences between formats ("MusicBrainz Album Id" / MUSICBRAINZ_ALBUMID). */
function tagReader(tags: Record<string, string>) {
  const flat = new Map<string, string>()
  for (const [k, v] of Object.entries(tags)) {
    const key = k
      .replace(/^.*:/, '')
      .replace(/[\s_\-:]/g, '')
      .toLowerCase()
    if (v?.trim() && !flat.has(key)) flat.set(key, v.trim())
  }
  return (...keys: string[]) => {
    for (const k of keys) {
      const v = flat.get(k)
      if (v) return v
    }
    return undefined
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuid = (v?: string) => {
  const first = v?.split(/[;/,]/)[0]?.trim()
  return first && UUID.test(first) ? first.toLowerCase() : undefined
}
const int = (v?: string) => {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * A library_tracks row from a file's tags, with the folder layout
 * (Artist/(Year) Album/file) as the fallback for untagged files.
 */
export function rowFromTags(
  path: string,
  musicRoot: string,
  probed: Awaited<ReturnType<typeof probe>>,
): typeof libraryTracks.$inferInsert {
  const t = tagReader(probed.tags)
  const parts = relative(musicRoot, path).split(sep)
  const folderArtist = parts.length >= 3 ? parts[0] : undefined
  const albumFolder = parts.length >= 3 ? parts[parts.length - 2] : undefined
  const folderYear = albumFolder?.match(/^\((\d{4})\)\s*/)?.[1]
  const folderAlbum = albumFolder?.replace(/^\(\d{4}\)\s*/, '')
  const fileTitle = basename(path)
    .replace(/\.[^.]+$/, '')
    .replace(/^.*_\d{1,3}_/, '')
    .replace(/^\d{1,3}[\s.\-_]+/, '')

  const artistName = t('artist') ?? folderArtist ?? 'Unknown Artist'
  const title = t('title') ?? fileTitle
  const yearRaw = t('originaldate', 'originalyear', 'tory', 'date', 'year') ?? folderYear
  const genre = t('genre')
    ?.split(/[;/,]/)
    .map((g) => g.trim())
    .filter(Boolean)
    .slice(0, 5)
    .join('; ')
  return {
    path,
    artistName,
    albumArtist: t('albumartist', 'album artist') ?? folderArtist,
    albumTitle: t('album') ?? folderAlbum,
    title,
    matchKey: matchKeyFor(artistName, title),
    trackNumber: int(t('track', 'tracknumber')),
    discNumber: int(t('disc', 'discnumber')),
    durationMs: probed.durationMs || undefined,
    isrc: t('isrc', 'tsrc')?.toUpperCase(),
    codec: probed.codec,
    bitrateKbps: probed.bitrateKbps,
    bitDepth: probed.bitDepth,
    qualityTier: tierOf(probed) ?? undefined,
    source: 'scan',
    artistMbid: uuid(t('musicbrainzartistid')),
    albumArtistMbid: uuid(t('musicbrainzalbumartistid')),
    releaseGroupMbid: uuid(t('musicbrainzreleasegroupid')),
    releaseYear: int(yearRaw?.match(/\d{4}/)?.[0]),
    releaseType: t('musicbrainzalbumtype', 'releasetype')?.split(/[;/,]/)[0]?.toLowerCase(),
    genre: genre || undefined,
  }
}

export type ScanResult = {
  files: number
  read: number
  failed: number
  /** Gone for good: deleted in Plex, or moved to another file name. */
  removed: number
  /** Newly not found, but not deleted either. */
  missing: number
  ms: number
}

export function createLibraryScanner(deps: {
  db: Database
  /** Every file Plex has a record of, under our folder names. Null = can't tell. */
  plexFiles?: (musicRoot: string) => Promise<string[] | null>
  log?: (m: string) => void
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  let plexAskedAt = 0
  const log = deps.log ?? ((m: string) => console.log(`[library-scan] ${m}`))
  let inFlight: Promise<ScanResult> | null = null

  async function run(musicRoot: string): Promise<ScanResult> {
    const started = Date.now()
    const root = musicRoot.replace(/\/+$/, '')
    const unread: string[] = []
    const files = await walk(root, unread)
    if (unread.includes(root)) throw new Error(`Can't read the music folder ${root}`)
    const known = new Map(
      (
        await deps.db
          .select({
            path: libraryTracks.path,
            mtime: libraryTracks.fileMtime,
            missingSince: libraryTracks.missingSince,
            plexSeenAt: libraryTracks.plexSeenAt,
            matchKey: libraryTracks.matchKey,
            albumTitle: libraryTracks.albumTitle,
          })
          .from(libraryTracks)
          .where(like(libraryTracks.path, `${root}/%`))
      ).map((r) => [r.path, r]),
    )
    const changed = files.filter((f) => {
      const row = known.get(f.path)
      return !row || Math.abs((row.mtime?.getTime() ?? 0) - f.mtimeMs) > 1
    })
    if (changed.length > 200) log(`reading ${changed.length} new or changed file(s)...`)

    let read = 0
    let failed = 0
    let pending: Array<typeof libraryTracks.$inferInsert> = []
    const flush = async () => {
      if (pending.length === 0) return
      const batch = pending
      pending = []
      await deps.db
        .insert(libraryTracks)
        .values(batch)
        .onConflictDoUpdate({
          target: libraryTracks.path,
          // A row the downloader wrote keeps its source and download link.
          set: {
            artistName: sql`excluded.artist_name`,
            albumArtist: sql`excluded.album_artist`,
            albumTitle: sql`excluded.album_title`,
            title: sql`excluded.title`,
            matchKey: sql`excluded.match_key`,
            trackNumber: sql`excluded.track_number`,
            discNumber: sql`excluded.disc_number`,
            durationMs: sql`excluded.duration_ms`,
            isrc: sql`coalesce(excluded.isrc, ${libraryTracks.isrc})`,
            codec: sql`excluded.codec`,
            bitrateKbps: sql`excluded.bitrate_kbps`,
            bitDepth: sql`excluded.bit_depth`,
            qualityTier: sql`excluded.quality_tier`,
            artistMbid: sql`coalesce(excluded.artist_mbid, ${libraryTracks.artistMbid})`,
            albumArtistMbid: sql`coalesce(excluded.album_artist_mbid, ${libraryTracks.albumArtistMbid})`,
            releaseGroupMbid: sql`coalesce(excluded.release_group_mbid, ${libraryTracks.releaseGroupMbid})`,
            releaseYear: sql`coalesce(excluded.release_year, ${libraryTracks.releaseYear})`,
            releaseType: sql`excluded.release_type`,
            genre: sql`excluded.genre`,
            fileMtime: sql`excluded.file_mtime`,
            missingSince: null,
            plexGoneAt: null,
          },
        })
    }

    let next = 0
    async function worker() {
      while (next < changed.length) {
        const f = changed[next++] as FileEntry
        try {
          const probed = await probe(f.path)
          pending.push({ ...rowFromTags(f.path, root, probed), fileMtime: new Date(f.mtimeMs) })
          read++
          if (pending.length >= BATCH) await flush()
          if (read % 2000 === 0) log(`${read} of ${changed.length} read`)
        } catch (err) {
          failed++
          if (failed <= 20) log(`could not read ${f.path}: ${errMsg(err)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker))
    await flush()

    const present = new Set(files.map((f) => f.path))
    const back = files.filter((f) => known.get(f.path)?.missingSince).map((f) => f.path)
    await inChunks(back, (paths) =>
      deps.db
        .update(libraryTracks)
        .set({ missingSince: null, plexGoneAt: null })
        .where(inArray(libraryTracks.path, paths)),
    )
    // Put back by hand: it's in the library again.
    if (read > 0) await monitorOwned(deps.db)
    if (back.length > 0) log(`${back.length} missing song(s) are back`)

    let gone = [...known.keys()].filter((p) => !present.has(p))
    if (unread.length > 0) {
      log(`could not read ${unread.length} folder(s) or file(s); keeping their songs as they are`)
      const skipped = new Set(unread)
      const unknown = (p: string) => {
        for (let d = p; d.length > root.length; d = dirname(d)) if (skipped.has(d)) return true
        return false
      }
      gone = gone.filter((p) => !unknown(p))
    }

    // Renamed: the song has just turned up under another name. A copy that was
    // here all along proves nothing; the lost file's drive may be offline.
    const arrived = new Set(changed.filter((f) => !known.has(f.path)).map((f) => f.path))
    const moved = arrived.size > 0 ? await findMoved(gone, known, arrived) : []
    await inChunks(moved, (paths) =>
      deps.db.delete(libraryTracks).where(inArray(libraryTracks.path, paths)),
    )
    const lost = new Set(moved)
    gone = gone.filter((p) => !lost.has(p))

    // Not found: marked, and cleared above once the file is back.
    let missing = 0
    await inChunks(gone, async (paths) => {
      const rows = await deps.db
        .update(libraryTracks)
        .set({ missingSince: new Date() })
        .where(and(inArray(libraryTracks.path, paths), isNull(libraryTracks.missingSince)))
        .returning({ id: libraryTracks.id })
      missing += rows.length
    })
    const removed = moved.length + (await followPlex(root, gone, files, unread, known))

    const result = {
      files: files.length,
      read,
      failed,
      removed,
      missing,
      ms: Date.now() - started,
    }
    if (read > 0 || removed > 0 || missing > 0) {
      log(
        `${files.length} files; read ${read}, ${failed} unreadable, ${removed} removed, ${missing} newly missing (${Math.round(result.ms / 1000)}s)`,
      )
    }
    return result
  }

  /** Of these gone files, the ones whose song just arrived as another file of the same album. */
  async function findMoved(
    gone: string[],
    known: Map<string, { matchKey: string; albumTitle: string | null }>,
    arrived: Set<string>,
  ): Promise<string[]> {
    const here = new Set<string>()
    const keyOf = (r: { matchKey: string; albumTitle: string | null }) =>
      `${r.matchKey}::${r.albumTitle ? albumTitleKey(r.albumTitle) : ''}`
    await inChunks(gone, async (paths) => {
      const keys = [...new Set(paths.flatMap((p) => known.get(p)?.matchKey ?? []))]
      const rows = await deps.db
        .select({
          path: libraryTracks.path,
          matchKey: libraryTracks.matchKey,
          albumTitle: libraryTracks.albumTitle,
        })
        .from(libraryTracks)
        .where(inArray(libraryTracks.matchKey, keys))
      for (const r of rows) if (arrived.has(r.path)) here.add(keyOf(r))
    })
    return gone.filter((p) => {
      const row = known.get(p)
      return row && here.has(keyOf(row))
    })
  }

  /**
   * Deleting in Plex drops its record too; when a drive is offline, Plex keeps
   * it. So a song goes only when Plex had it, and has said twice that it's gone.
   */
  async function followPlex(
    root: string,
    gone: string[],
    files: FileEntry[],
    unread: string[],
    known: Map<string, { plexSeenAt: Date | null }>,
  ): Promise<number> {
    if (!deps.plexFiles || unread.length > 0) return 0
    if (files.length === 0 || isMassLoss(gone.length, known.size)) {
      if (gone.length > 0)
        log(`${gone.length} of ${known.size} songs are missing. Is a drive offline?`)
      return 0
    }
    if (gone.length === 0 && now() - plexAskedAt < PLEX_LEARN_MS) return 0
    const listed = await deps.plexFiles(root).catch((err) => {
      log(`could not ask Plex which songs it has: ${errMsg(err)}`)
      return null
    })
    if (!listed) return 0
    plexAskedAt = now()
    const inPlex = new Set(listed.map(stem))
    const agreed = files.filter((f) => inPlex.has(stem(f.path))).length
    if (agreed < files.length * PLEX_AGREES) {
      log(`Plex lists only ${agreed} of ${files.length} files; not removing any missing song`)
      return 0
    }

    const unseen = [...files.map((f) => f.path), ...gone].filter(
      (p) => !known.get(p)?.plexSeenAt && inPlex.has(stem(p)),
    )
    await inChunks(unseen, (paths) =>
      deps.db
        .update(libraryTracks)
        .set({ plexSeenAt: new Date(now()) })
        .where(and(inArray(libraryTracks.path, paths), isNull(libraryTracks.plexSeenAt))),
    )
    await inChunks(
      gone.filter((p) => inPlex.has(stem(p))),
      (paths) =>
        deps.db
          .update(libraryTracks)
          .set({ plexGoneAt: null })
          .where(and(inArray(libraryTracks.path, paths), isNotNull(libraryTracks.plexGoneAt))),
    )

    const deleted: string[] = []
    for (const p of gone) {
      if (inPlex.has(stem(p))) continue
      // Really not there, rather than unreachable or back since the scan began.
      const code = await stat(p).then(
        () => 'here',
        (err) => (err as NodeJS.ErrnoException).code,
      )
      if (code === 'ENOENT') deleted.push(p)
    }
    let removed = 0
    await inChunks(deleted, async (paths) => {
      const rows = await deps.db
        .delete(libraryTracks)
        .where(
          and(
            inArray(libraryTracks.path, paths),
            isNotNull(libraryTracks.missingSince),
            lte(libraryTracks.plexGoneAt, new Date(now() - PLEX_CONFIRM_MS)),
          ),
        )
        .returning()
      await keepUnmonitored(deps.db, rows, 'plex')
      await dropEmptyAlbums(deps.db, rows)
      for (const r of rows) await cancelUpgradesOf(deps.db, r.path)
      removed += rows.length
      // The first time Plex says so; the next check settles it.
      await deps.db
        .update(libraryTracks)
        .set({ plexGoneAt: new Date(now()) })
        .where(
          and(
            inArray(libraryTracks.path, paths),
            isNotNull(libraryTracks.plexSeenAt),
            isNull(libraryTracks.plexGoneAt),
          ),
        )
    })
    if (removed > 0) log(`${removed} song(s) were deleted in Plex; removed them here too`)
    return removed
  }

  return {
    /** Bring library_tracks up to date with the folder. Concurrent calls share one scan. */
    scan(musicRoot: string): Promise<ScanResult> {
      if (!inFlight) {
        inFlight = run(musicRoot).finally(() => {
          inFlight = null
        })
      }
      return inFlight
    },
    isScanning: () => inFlight != null,
  }
}

async function inChunks(items: string[], run: (chunk: string[]) => PromiseLike<unknown>) {
  for (let i = 0; i < items.length; i += 500) await run(items.slice(i, i + 500))
}

export type LibraryScanner = ReturnType<typeof createLibraryScanner>

/** Rows for files under a music folder. */
export const underRoot = (root: string) => like(libraryTracks.path, `${root.replace(/\/+$/, '')}/%`)
