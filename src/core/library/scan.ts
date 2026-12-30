import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { inArray, like, sql } from 'drizzle-orm'
import { probe } from '@/core/acquire/import'
import { tierOf } from '@/core/acquire/quality'
import { matchKeyFor } from '@/core/catalog/match'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { libraryTracks } from '@/db/schema'

// What's actually in the music folder, read from the files themselves:
// one library_tracks row per audio file, refreshed only when a file's
// modification time changes. Picard and DJ Llama write MusicBrainz ids
// into the tags, so albums keep their release-group ids (see
// sources/filesystem.ts).

const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff?|wma|ape|wv)$/i
const PROBE_CONCURRENCY = 6
const BATCH = 200

type FileEntry = { path: string; mtimeMs: number }

// A drive or share that drops out can also look like an empty folder. Losing
// this much at once is believed only after it has lasted this long.
const MASS_LOSS_MIN = 100
const MASS_LOSS_SHARE = 0.1
const MASS_LOSS_MS = 7 * 86_400_000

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
  removed: number
  ms: number
}

export function createLibraryScanner(deps: { db: Database; log?: (m: string) => void }) {
  const log = deps.log ?? ((m: string) => console.log(`[library-scan] ${m}`))
  let inFlight: Promise<ScanResult> | null = null
  let massLossSince: number | null = null

  async function run(musicRoot: string): Promise<ScanResult> {
    const started = Date.now()
    const root = musicRoot.replace(/\/+$/, '')
    const unread: string[] = []
    const files = await walk(root, unread)
    if (unread.includes(root)) throw new Error(`Can't read the music folder ${root}`)
    const known = new Map(
      (
        await deps.db
          .select({ path: libraryTracks.path, mtime: libraryTracks.fileMtime })
          .from(libraryTracks)
          .where(like(libraryTracks.path, `${root}/%`))
      ).map((r) => [r.path, r.mtime?.getTime() ?? 0]),
    )
    const changed = files.filter((f) => Math.abs((known.get(f.path) ?? -1) - f.mtimeMs) > 1)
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

    // Files that are gone (deleted, renamed, replaced by an upgrade).
    let removed = 0
    const present = new Set(files.map((f) => f.path))
    let gone = [...known.keys()].filter((p) => !present.has(p))
    if (unread.length > 0) {
      log(`could not read ${unread.length} folder(s) or file(s); keeping their songs in the list`)
      const skipped = new Set(unread)
      const unknown = (p: string) => {
        for (let d = p; d.length > root.length; d = dirname(d)) if (skipped.has(d)) return true
        return false
      }
      gone = gone.filter((p) => !unknown(p))
    }
    if (gone.length > MASS_LOSS_MIN && gone.length > known.size * MASS_LOSS_SHARE) {
      massLossSince ??= started
      if (started - massLossSince < MASS_LOSS_MS) {
        log(
          `${gone.length} of ${known.size} songs are missing from the music folder. Is a drive offline? Keeping them in the list for now.`,
        )
        gone = []
      }
    } else massLossSince = null
    for (let i = 0; i < gone.length; i += 500) {
      const chunk = gone.slice(i, i + 500)
      const res = await deps.db
        .delete(libraryTracks)
        .where(inArray(libraryTracks.path, chunk))
        .returning({ id: libraryTracks.id })
      removed += res.length
    }

    const result = { files: files.length, read, failed, removed, ms: Date.now() - started }
    if (read > 0 || removed > 0) {
      log(
        `${files.length} files; read ${read}, ${failed} unreadable, ${removed} removed (${Math.round(result.ms / 1000)}s)`,
      )
    }
    return result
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

export type LibraryScanner = ReturnType<typeof createLibraryScanner>

/** Rows for files under a music folder. */
export const underRoot = (root: string) => like(libraryTracks.path, `${root.replace(/\/+$/, '')}/%`)
