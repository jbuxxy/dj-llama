import { mkdir, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { Catalog, CatalogAlbum, CatalogTrack } from '@/core/catalog'
import { splitBundle, titleVariants } from '@/core/catalog/album-title'
import {
  albumTrackMatches,
  artistCreditMatches,
  durationTolerance,
  matchKeyFor,
  titleMatches,
} from '@/core/catalog/match'
import { albumTier, isVariousArtistsSoundtrack } from '@/core/catalog/original-album'
import type { LibraryTrouble } from '@/core/library/offline'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import {
  claimNextDownload,
  type DownloadRow,
  deleteLibraryTrack,
  enqueueDownload,
  findOwnedTrack,
  hasAlbumFiledUnder,
  requeueInFlightDownloads,
  updateDownload,
  upsertLibraryTrack,
} from '@/db/queries/downloads'
import {
  forgetMissing,
  isUnmonitored,
  monitorAgain,
  monitorAlbumAgain,
} from '@/db/queries/unmonitored'
import {
  decodesCleanly,
  exists,
  libraryRelativePath,
  looksTranscoded,
  moveFile,
  probe,
  resolveLibraryPath,
  sameNameSong,
  type TrackMeta,
  verifyDownloaded,
  writeTagged,
} from './import'
import {
  inRange,
  isPreferred,
  type QualityRange,
  type QualityTier,
  rankByQuality,
  sourceCanSatisfy,
  tierRank,
} from './quality'
import { pickRequestedAlbum } from './request-album'
import {
  BotCheckError,
  candidateKey,
  cleanWorkRoot,
  createSourceHealth,
  freeBytes,
  nextRetryAt,
  type SourceHealth,
} from './resilience'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from './types'

// The built-in downloader: plans what to fetch for a missing song (original
// album first, then the single), and a worker that claims queued downloads,
// picks a source by the quality slider, downloads, verifies, tags and files
// them into the library.

const POLL_IDLE_MS = 5_000
const CANDIDATES_TRIED = 3
// Don't start a download that could fill the disk mid-write.
const MIN_FREE_BYTES = 2 * 1024 ** 3
const LOW_DISK_RETRY_MS = 30 * 60_000
const OFFLINE_RETRY_MS = 15 * 60_000

/** The file an upgrade would replace can't be found: its drive may be offline. */
class ReplacedFileGone extends Error {}

export type DownloaderDeps = {
  db: Database
  catalog: Catalog
  /** MusicBrainz lookups for album requests (release group -> barcodes/tracklist). */
  /** In priority order (Deezer -> Soulseek -> YouTube by default). */
  sources: () => Promise<AcquireSource[]>
  range: () => Promise<QualityRange>
  /**
   * Library root and scratch space (one subfolder per download), read fresh
   * per job so settings changes apply without a restart. Null = the
   * downloader is disabled or not configured: the worker idles.
   */
  paths: () => Promise<{ musicRoot: string; workRoot: string } | null>
  concurrency?: number
  /** True = don't start new downloads for now (in-flight ones finish). */
  hold?: () => boolean
  /** Part of the music folder is out of reach (core/library/offline.ts). */
  trouble?: () => Promise<LibraryTrouble | null>
  /** Files landed in the library: trigger a Plex scan / playlist re-push. */
  onImported?: (row: DownloadRow, files: string[]) => Promise<void>
  /** Any status/progress change (realtime UI). */
  onChange?: (
    row: Pick<DownloadRow, 'id' | 'status' | 'progress' | 'error'> & Partial<DownloadRow>,
  ) => void
  log?: (msg: string) => void
  /** Shared circuit breaker (exposed to the UI); a private one is made when omitted. */
  sourceHealth?: SourceHealth
}

type CatalogSnapshot = {
  /** A result a person chose by hand (manual search or a pasted link): tried alone, once. */
  manualPick?: SourceCandidate
  /** Someone pressed Download again (or Monitor) on this very song. */
  again?: boolean
  provider?: string
  /** No catalog lists this album: no tracklist, file-sharing sources only. */
  uncatalogued?: boolean
  album?: CatalogAlbum | null
  albumTracks?: Array<
    Pick<CatalogTrack, 'title' | 'trackNumber' | 'discNumber' | 'isrc' | 'durationMs'> & {
      /** The track's own artist (compilations, soundtracks); the album's when absent. */
      artistName?: string
    }
  >
  // The single-song fallback when the album can't be found anywhere.
  song?: {
    artistName: string
    title: string
    isrc?: string
    durationMs?: number
    albumTitle?: string
  }
  /** Artwork the source playlist gave (Spotify, etc.), used when nothing better is known. */
  playlistCoverUrl?: string
  /** A song missing from this album: a copy elsewhere doesn't fill the gap. */
  fillsAlbum?: string
  /** An upgrade: the tier of the copy it replaces (anything not better is rejected). */
  upgradeFromTier?: QualityTier
  /** How to file the song whatever its source says: an upgrade keeps the old tags, an album's missing song its place. */
  library?: {
    albumArtist?: string
    albumTitle?: string
    trackNumber?: number
    discNumber?: number
    releaseYear?: number
    releaseGroupMbid?: string
    albumArtistMbid?: string
    isrc?: string
  }
  /** MusicBrainz ids of a requested album, written into the file tags. */
  musicbrainz?: { releaseGroupId: string; artistId?: string }
}

/**
 * The album a requested album's songs must already be on to be skipped: a
 * copy owned as a single (or on another album) doesn't count, so the album
 * comes complete, whether the album was requested or found through one of its
 * songs. Undefined = a copy anywhere will do: songs, singles, and hits
 * collections fetched only because nothing else has the song.
 */
function wholeAlbumTitle(a: {
  title: string
  wantedTrackTitle?: string | null
  album?: CatalogAlbum | null
  trackCount: number
}): string | undefined {
  if (a.album?.isSingle || a.trackCount < 2) return undefined
  if (a.wantedTrackTitle && (!a.album || albumTier(a.album) !== 0)) return undefined
  return a.title
}

const wholeAlbumFor = (row: DownloadRow): string | undefined => {
  const snap = (row.catalog ?? {}) as CatalogSnapshot
  if (row.kind === 'track') return snap.fillsAlbum
  return row.kind === 'album'
    ? wholeAlbumTitle({
        title: row.title,
        wantedTrackTitle: row.wantedTrackTitle,
        album: snap.album,
        trackCount: snap.albumTracks?.length ?? 0,
      })
    : undefined
}

/** Spotify's playlist art is 300px; the same image id also exists at 640px. */
export function largerCover(url: string | undefined): string | undefined {
  return url?.replace('/ab67616d00001e02', '/ab67616d0000b273')
}

/**
 * Apple titles singles/EPs "Song - Single" / "Song - EP"; the library uses
 * the plain release title.
 */
export function plainAlbumTitle(title: string): string {
  return title.replace(/\s+-\s+(single|ep)$/i, '').trim() || title
}

/**
 * The artist folder an import is filed under. A collaboration credit
 * ("Sonsi & STUTS") goes under the artist that was asked for, so it lands
 * beside that artist's other music instead of in a new folder; "Various
 * Artists" compilations keep their own folder, as in the existing library.
 */
export function libraryAlbumArtist(
  credit: string | undefined,
  requested: string,
): string | undefined {
  if (!credit) return undefined
  if (/^various artists$/i.test(credit.trim())) return credit
  return artistCreditMatches(credit, requested) ? requested : credit
}

const VARIOUS_ARTISTS = 'Various Artists'
/** Various Artists on MusicBrainz. */
const VARIOUS_ARTISTS_MBID = '89ad4ac3-39f7-470e-963a-56509c546377'

export function createDownloader(deps: DownloaderDeps) {
  const log = deps.log ?? ((m: string) => console.log(`[downloader] ${m}`))
  let running = false
  let stopRequested = false
  const active = new Set<Promise<void>>()
  const health = deps.sourceHealth ?? createSourceHealth()

  async function set(row: DownloadRow, patch: Partial<DownloadRow>) {
    Object.assign(row, patch)
    await updateDownload(deps.db, row.id, patch)
    deps.onChange?.({ ...row })
  }

  // ---------------------------------------------------------------- planning

  /**
   * Queue the fetch for one missing song. Returns what happened so callers
   * (playlist import) can report it.
   */
  async function planMissingSong(wanted: {
    artistName: string
    title: string
    durationMs?: number
    /** The album/cover the playlist listed -- the fallback when no catalog knows the song. */
    albumTitle?: string
    coverUrl?: string
    playlistId?: number | null
    requestId?: number | null
    /** A person asked for this song: get it even if it was deleted before. */
    again?: boolean
  }): Promise<{
    outcome: 'owned' | 'queued' | 'already-queued' | 'unmonitored'
    downloadId?: number
    kind?: 'album' | 'track'
    /** Owned, but its file can't be found right now. */
    missing?: boolean
  }> {
    const again = wanted.again ?? wanted.requestId != null
    const resolved = await deps.catalog.resolveRecording(wanted)
    const isrc = resolved?.isrc
    const durationMs = wanted.durationMs ?? resolved?.track.durationMs

    const key = { isrc, matchKey: matchKeyFor(wanted.artistName, wanted.title), durationMs }
    const owned = await findOwnedTrack(deps.db, key)
    if (owned) {
      return { outcome: 'owned', ...(owned.missingSince ? { missing: true } : {}) }
    }
    if (again) await monitorAgain(deps.db, key)
    else if (await isUnmonitored(deps.db, key)) return { outcome: 'unmonitored' }

    const song = {
      artistName: wanted.artistName,
      title: wanted.title,
      isrc,
      durationMs,
      albumTitle: resolved?.originalAlbum?.title ?? wanted.albumTitle,
    }
    const playlistCoverUrl = largerCover(wanted.coverUrl)
    const album = resolved?.originalAlbum
    // Original album first -- unless the "album" is itself just the single.
    if (album && albumTier(album) !== 1) {
      const albumTracks = await deps.catalog.albumTracks(album)
      const snapshot: CatalogSnapshot = {
        provider: resolved?.provider,
        album,
        albumTracks: albumTracks.map((t) => ({
          title: t.title,
          artistName: t.artistName,
          trackNumber: t.trackNumber,
          discNumber: t.discNumber,
          isrc: t.isrc,
          durationMs: t.durationMs,
        })),
        song,
        playlistCoverUrl,
      }
      const { row, created } = await enqueueDownload(deps.db, {
        kind: 'album',
        artistName: album.artistName,
        title: album.title,
        albumTitle: album.title,
        wantedTrackTitle: wanted.title,
        isrc,
        upc: album.upc,
        releaseDate: album.releaseDate,
        catalog: snapshot as Record<string, unknown>,
        playlistId: wanted.playlistId,
        requestId: wanted.requestId,
      })
      return { outcome: created ? 'queued' : 'already-queued', downloadId: row.id, kind: 'album' }
    }
    return enqueueSingle(song, {
      provider: resolved?.provider,
      album,
      playlistId: wanted.playlistId,
      requestId: wanted.requestId,
      releaseDate: album?.releaseDate,
      playlistCoverUrl,
    })
  }

  async function enqueueSingle(
    song: NonNullable<CatalogSnapshot['song']>,
    ctx: {
      provider?: string
      album?: CatalogAlbum | null
      playlistId?: number | null
      requestId?: number | null
      releaseDate?: string
      parentId?: number | null
      playlistCoverUrl?: string
      fillsAlbum?: string
      again?: boolean
      library?: CatalogSnapshot['library']
    },
  ) {
    const { row, created } = await enqueueDownload(deps.db, {
      parentId: ctx.parentId,
      kind: 'track',
      artistName: song.artistName,
      title: song.title,
      albumTitle: song.albumTitle ?? ctx.album?.title,
      isrc: song.isrc,
      durationMs: song.durationMs,
      releaseDate: ctx.releaseDate,
      catalog: {
        provider: ctx.provider,
        album: ctx.album ?? null,
        song,
        playlistCoverUrl: ctx.playlistCoverUrl,
        fillsAlbum: ctx.fillsAlbum,
        ...(ctx.again ? { again: true } : {}),
        library: ctx.library,
      } as Record<string, unknown>,
      playlistId: ctx.playlistId,
      requestId: ctx.requestId,
    })
    return {
      outcome: created ? ('queued' as const) : ('already-queued' as const),
      downloadId: row.id,
      kind: 'track' as const,
    }
  }

  /**
   * Queue an album named only by artist and title (requests and picks from
   * before catalog ids): found in the catalog, then queued like any other.
   */
  async function planAlbumByTitle(req: {
    artistName: string
    title: string
    artistMbid?: string
    requestId?: number | null
    requestedByUserId?: number | null
    again?: boolean
  }): Promise<{
    outcome: 'owned' | 'queued' | 'already-queued' | 'unknown' | 'unmonitored'
    downloadId?: number
    albumTitle?: string
  }> {
    // A catalog album whose tracklist won't load (its service rate-limited or
    // the album pulled) is still worth fetching by name from Soulseek/Usenet.
    const planFound = async (album: CatalogAlbum | null, title: string) => {
      const res = album ? await planCatalogAlbum(album, req) : { outcome: 'unknown' as const }
      return res.outcome === 'unknown' ? queueUncatalogued({ ...req, title }) : res
    }
    const found = await findAlbumByTitle(req.artistName, req.title)
    if (found) return planFound(found, req.title)

    // A bundle ("2 for 1: A + B") is the albums inside it.
    const parts = splitBundle(req.title)
    if (parts) {
      const results = []
      for (const part of parts) {
        results.push(await planFound(await findAlbumByTitle(req.artistName, part), part))
      }
      const queued = results.find((r) => r.outcome === 'queued' || r.outcome === 'already-queued')
      if (queued) return { ...queued, albumTitle: parts.join(' / ') }
      // Every part is planned or queued by name, so nothing queued means all owned.
      return { outcome: 'owned' }
    }
    return queueUncatalogued(req)
  }

  /** Every title the album might go by, on every catalog in turn. */
  async function findAlbumByTitle(artistName: string, title: string) {
    for (const variant of titleVariants(title, artistName)) {
      const hit = await deps.catalog.findAlbum(artistName, variant, (albums) =>
        pickRequestedAlbum(albums, { artistName, title: variant }),
      )
      if (hit) return hit
    }
    return null
  }

  /**
   * An album no catalog lists (a live bootleg, a B-sides set): handed to the
   * file-sharing sources, which find it by its folder or release name. With no
   * tracklist to check against, only Soulseek and Usenet are asked (see
   * findCandidates).
   */
  async function queueUncatalogued(req: {
    artistName: string
    title: string
    requestId?: number | null
    requestedByUserId?: number | null
    again?: boolean
  }) {
    if (req.again) await monitorAlbumAgain(deps.db, req.artistName, req.title)
    const { row, created } = await enqueueDownload(deps.db, {
      kind: 'album',
      artistName: req.artistName,
      title: req.title,
      albumTitle: req.title,
      catalog: { uncatalogued: true } satisfies CatalogSnapshot as Record<string, unknown>,
      requestId: req.requestId,
      requestedByUserId: req.requestedByUserId,
    })
    return {
      outcome: created ? ('queued' as const) : ('already-queued' as const),
      downloadId: row.id,
      albumTitle: req.title,
    }
  }

  /**
   * Queue a catalog album as-is -- a followed artist's new release, which
   * MusicBrainz usually doesn't list yet.
   */
  async function planCatalogAlbum(
    album: CatalogAlbum,
    ctx: {
      artistMbid?: string
      requestedByUserId?: number | null
      requestId?: number | null
      /** A person asked for this album: get its songs even if they were deleted before. */
      again?: boolean
    },
    /** The tracklist when the caller already has it (Deezer albums the catalog can't list). */
    known?: CatalogTrack[],
  ) {
    const tracks = known ?? (await deps.catalog.albumTracks(album))
    if (tracks.length === 0) return { outcome: 'unknown' as const }
    return queueAlbum(
      {
        album,
        artistName: album.artistName,
        tracks: tracks.map((t) => ({
          title: t.title,
          artistName: t.artistName,
          trackNumber: t.trackNumber,
          discNumber: t.discNumber,
          isrc: t.isrc,
          durationMs: t.durationMs,
        })),
      },
      ctx,
    )
  }

  async function queueAlbum(
    planned: {
      album: CatalogAlbum
      artistName: string
      tracks: NonNullable<CatalogSnapshot['albumTracks']>
      musicbrainz?: CatalogSnapshot['musicbrainz']
    },
    req: { requestId?: number | null; requestedByUserId?: number | null; again?: boolean },
  ): Promise<{
    outcome: 'owned' | 'queued' | 'already-queued' | 'unmonitored'
    downloadId?: number
    albumTitle?: string
    /** Owned, but some of its files can't be found right now. */
    missing?: boolean
  }> {
    const { album, tracks, musicbrainz } = planned
    const onAlbum = wholeAlbumTitle({ title: album.title, album, trackCount: tracks.length })
    let removed = 0
    let missing = false
    const wanted = []
    for (const t of tracks) {
      const key = {
        isrc: t.isrc,
        matchKey: matchKeyFor(t.artistName ?? planned.artistName, t.title),
        durationMs: t.durationMs,
        onAlbum,
      }
      const owned = await findOwnedTrack(deps.db, key)
      if (owned) {
        if (owned.missingSince) missing = true
        continue
      }
      if (!req.again && (await isUnmonitored(deps.db, key))) removed++
      else wanted.push(key)
    }
    if (tracks.length > 0 && wanted.length === 0) {
      return {
        outcome: removed > 0 ? 'unmonitored' : 'owned',
        albumTitle: album.title,
        ...(missing ? { missing } : {}),
      }
    }
    if (req.again) for (const key of wanted) await monitorAgain(deps.db, key)

    const snapshot: CatalogSnapshot = {
      provider: album.provider,
      album,
      albumTracks: tracks,
      musicbrainz,
    }
    const { row, created } = await enqueueDownload(deps.db, {
      kind: 'album',
      artistName: album.artistName || planned.artistName,
      title: album.title,
      albumTitle: album.title,
      upc: album.upc,
      releaseDate: album.releaseDate,
      catalog: snapshot as Record<string, unknown>,
      requestId: req.requestId,
      requestedByUserId: req.requestedByUserId,
    })
    return {
      outcome: created ? 'queued' : 'already-queued',
      downloadId: row.id,
      albumTitle: album.title,
    }
  }

  /** Get a deleted or missing song again, back in the place it had. */
  async function planSongAgain(song: {
    artistName: string
    albumArtist: string | null
    albumTitle: string | null
    title: string
    matchKey: string
    isrc: string | null
    durationMs: number | null
    trackNumber: number | null
    discNumber: number | null
    releaseYear: number | null
    releaseGroupMbid: string | null
    albumArtistMbid: string | null
  }) {
    const fillsAlbum = song.albumTitle ?? undefined
    const key = {
      isrc: song.isrc,
      matchKey: song.matchKey,
      durationMs: song.durationMs,
      onAlbum: fillsAlbum,
    }
    await monitorAgain(deps.db, key)
    await forgetMissing(deps.db, key)
    if (await findOwnedTrack(deps.db, { ...key, presentOnly: true })) {
      return { outcome: 'owned' as const }
    }
    return enqueueSingle(
      {
        artistName: song.artistName,
        title: song.title,
        isrc: song.isrc ?? undefined,
        durationMs: song.durationMs ?? undefined,
        albumTitle: fillsAlbum,
      },
      {
        fillsAlbum,
        again: true,
        releaseDate: song.releaseYear ? String(song.releaseYear) : undefined,
        library: {
          albumArtist: song.albumArtist ?? undefined,
          albumTitle: fillsAlbum,
          trackNumber: song.trackNumber ?? undefined,
          discNumber: song.discNumber ?? undefined,
          releaseYear: song.releaseYear ?? undefined,
          releaseGroupMbid: song.releaseGroupMbid ?? undefined,
          albumArtistMbid: song.albumArtistMbid ?? undefined,
          isrc: song.isrc ?? undefined,
        },
      },
    )
  }

  /** Queue a better copy of a library file that's below the preferred quality. */
  async function planUpgrade(track: {
    path: string
    artistName: string
    title: string
    albumArtist?: string | null
    albumTitle?: string | null
    trackNumber?: number | null
    discNumber?: number | null
    isrc?: string | null
    durationMs?: number | null
    releaseYear?: number | null
    releaseGroupMbid?: string | null
    albumArtistMbid?: string | null
    qualityTier: QualityTier
  }) {
    const { row, created } = await enqueueDownload(deps.db, {
      kind: 'track',
      artistName: track.artistName,
      title: track.title,
      albumTitle: track.albumTitle,
      isrc: track.isrc,
      durationMs: track.durationMs,
      releaseDate: track.releaseYear ? String(track.releaseYear) : null,
      replacesPath: track.path,
      catalog: {
        upgradeFromTier: track.qualityTier,
        song: { artistName: track.artistName, title: track.title },
        library: {
          albumArtist: track.albumArtist ?? undefined,
          albumTitle: track.albumTitle ?? undefined,
          trackNumber: track.trackNumber ?? undefined,
          discNumber: track.discNumber ?? undefined,
          releaseYear: track.releaseYear ?? undefined,
          releaseGroupMbid: track.releaseGroupMbid ?? undefined,
          albumArtistMbid: track.albumArtistMbid ?? undefined,
          isrc: track.isrc ?? undefined,
        },
      },
    })
    return { created, downloadId: row.id }
  }

  // ----------------------------------------------------------- source search

  function wantedFor(row: DownloadRow): Wanted {
    const snap = (row.catalog ?? {}) as CatalogSnapshot
    return {
      kind: row.kind as 'album' | 'track',
      artistName: row.artistName,
      title: row.title,
      albumTitle: row.albumTitle ?? undefined,
      wantedTrackTitle: row.wantedTrackTitle ?? undefined,
      isrc: row.kind === 'track' ? (row.isrc ?? undefined) : undefined,
      upc: row.upc ?? undefined,
      durationMs: row.durationMs ?? undefined,
      year: row.releaseDate?.match(/^\d{4}/)?.[0],
      uncatalogued: snap.uncatalogued || undefined,
      tracks: snap.albumTracks?.map((t) => ({
        title: t.title,
        trackNumber: t.trackNumber,
        discNumber: t.discNumber,
        isrc: t.isrc,
        durationMs: t.durationMs,
      })),
    }
  }

  /**
   * Candidates best-first by the quality slider. Sources are asked in
   * priority order and searching stops at the first candidate exactly at
   * the preferred tier (fast path); otherwise every source is asked and the
   * closest-to-preferred wins.
   */
  async function findCandidates(
    wanted: Wanted,
    range: QualityRange,
    blocklist: Set<string>,
    /** An upgrade: only copies better than this are any use. */
    betterThan?: QualityTier,
  ): Promise<{ ranked: Array<SourceCandidate & { sourcePriority: number }>; errors: string[] }> {
    const sources = await deps.sources()
    const all: Array<SourceCandidate & { sourcePriority: number }> = []
    const errors: string[] = []
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i] as AcquireSource
      // Without a tracklist only a folder or release name can confirm the
      // album, which Deezer and YouTube searches don't give.
      if (wanted.uncatalogued && source.id !== 'soulseek' && source.id !== 'usenet') continue
      // A broken source (expired login, slskd down) is skipped for a while
      // so the others keep working instead of every search failing.
      if (health.isSidelined(source.id)) continue
      try {
        if (!sourceCanSatisfy(await source.deliverable(), range)) continue
        const found = (await source.search(wanted))
          .filter((c) => !blocklist.has(candidateKey(c)))
          .filter((c) => !betterThan || tierRank(c.tier) > tierRank(betterThan))
          .map((c) => ({ ...c, sourcePriority: i }))
        health.recordSuccess(source.id)
        all.push(...found)
        if (found.some((c) => isPreferred(c.tier, range))) break
      } catch (err) {
        health.recordFailure(source.id, errMsg(err))
        errors.push(`${source.id}: ${errMsg(err)}`)
        log(
          `${source.id} search failed for "${wanted.artistName} - ${wanted.title}": ${errMsg(err)}`,
        )
      }
    }
    return { ranked: rankByQuality(all, range), errors }
  }

  // ----------------------------------------------------------------- import

  /**
   * Whether this album is filed under Various Artists instead of whoever the
   * catalog credits. One already in the library under that credit stays
   * there, so its missing songs join it.
   */
  async function filedAsVarious(row: DownloadRow): Promise<boolean> {
    const snap = (row.catalog ?? {}) as CatalogSnapshot
    if (row.kind !== 'album' || !snap.album || !snap.albumTracks) return false
    if (!isVariousArtistsSoundtrack(snap.album, snap.albumTracks)) return false
    const credit = libraryAlbumArtist(
      snap.album.artistName,
      snap.song?.artistName ?? row.artistName,
    )
    return !(
      credit &&
      normalize(credit) !== normalize(VARIOUS_ARTISTS) &&
      (await hasAlbumFiledUnder(deps.db, credit, plainAlbumTitle(snap.album.title)))
    )
  }

  function metaFor(
    row: DownloadRow,
    file: DownloadedFile,
    probed: Awaited<ReturnType<typeof probe>>,
    /** Who the source credits, when it found the song on its album under someone else. */
    creditedArtist?: string,
    various = false,
  ): {
    meta: TrackMeta
    expectedDurationMs?: number
    isrc?: string
    onTracklist: boolean
  } {
    const snap = (row.catalog ?? {}) as CatalogSnapshot
    const album = snap.album ?? null
    const hint = file.hint ?? {}
    const tagTitle = probed.tags.title
    // An untagged file in an album folder is named after the song, not the album.
    const fileTitle = basename(file.path, extname(file.path)).replace(/^\d{1,3}[\s._-]+/, '')
    const title = hint.title ?? tagTitle ?? (row.kind === 'album' ? fileTitle : row.title)
    const trackNo = hint.trackNumber ?? (Number.parseInt(probed.tags.track ?? '', 10) || undefined)

    // The same song by title; one that only matches once the album's own label
    // ("(Instrumental)") is set aside must also have the right length.
    const isTrack = (t: { title: string; durationMs?: number }) =>
      titleMatches(title, t.title) ||
      (t.durationMs != null &&
        probed.durationMs > 0 &&
        Math.abs(probed.durationMs - t.durationMs) <= durationTolerance(t.durationMs) &&
        albumTrackMatches(title, t.title, album?.title ?? row.title))

    // Match the file to the catalog tracklist (album fetches) for the
    // authoritative title/number/ISRC/length.
    let catalogTrack: CatalogSnapshot['albumTracks'] extends Array<infer T> | undefined
      ? T | undefined
      : never
    if (row.kind === 'album' && snap.albumTracks) {
      catalogTrack =
        (hint.isrc ? snap.albumTracks.find((t) => t.isrc === hint.isrc) : undefined) ??
        snap.albumTracks.find(isTrack) ??
        (trackNo != null
          ? snap.albumTracks.find(
              (t) => t.trackNumber === trackNo && (t.discNumber ?? 1) === (hint.discNumber ?? 1),
            )
          : undefined)
    }
    // Last resort when no catalog or source named an album: the file's own
    // tags (a Soulseek rip usually carries them). With nothing at all the
    // song is filed as its own single, track 1.
    const fileAlbum = probed.tags.album?.trim() || undefined
    const fileYear = (probed.tags.date ?? probed.tags.year)?.match(/\b(19|20)\d{2}\b/)?.[0]
    const knownAlbum = album?.title ?? hint.albumTitle ?? row.albumTitle ?? fileAlbum
    const discCount = snap.albumTracks
      ? Math.max(1, ...snap.albumTracks.map((t) => t.discNumber ?? 1))
      : undefined

    const meta: TrackMeta = {
      artistName:
        row.kind === 'track'
          ? (creditedArtist ?? row.artistName)
          : (hint.artistName ?? row.artistName),
      albumArtist: libraryAlbumArtist(
        album?.artistName ??
          hint.albumArtist ??
          (row.kind === 'album' ? row.artistName : undefined),
        snap.song?.artistName ?? row.artistName,
      ),
      albumTitle: plainAlbumTitle(knownAlbum ?? row.title),
      title: catalogTrack?.title ?? (row.kind === 'track' ? row.title : title),
      trackNumber: catalogTrack?.trackNumber ?? (knownAlbum ? trackNo : 1),
      discNumber: catalogTrack?.discNumber ?? hint.discNumber,
      discCount,
      year: album?.releaseDate ?? row.releaseDate ?? hint.releaseDate ?? fileYear,
      isrc:
        catalogTrack?.isrc ??
        hint.isrc ??
        (row.kind === 'track' ? (row.isrc ?? undefined) : undefined),
      coverUrl: album?.coverUrl ?? hint.coverUrl ?? snap.playlistCoverUrl,
      releaseGroupMbid: snap.musicbrainz?.releaseGroupId,
      albumArtistMbid: snap.musicbrainz?.artistId,
    }
    if (various) {
      meta.albumArtist = VARIOUS_ARTISTS
      meta.albumArtistMbid = VARIOUS_ARTISTS_MBID
    }
    const lib = snap.library
    if (lib) {
      if (lib.albumArtist) meta.albumArtist = lib.albumArtist
      if (lib.albumTitle) meta.albumTitle = lib.albumTitle
      meta.trackNumber = lib.trackNumber ?? meta.trackNumber
      meta.discNumber = lib.discNumber ?? meta.discNumber
      if (lib.releaseYear) meta.year = String(lib.releaseYear)
      meta.releaseGroupMbid = lib.releaseGroupMbid ?? meta.releaseGroupMbid
      meta.albumArtistMbid = lib.albumArtistMbid ?? meta.albumArtistMbid
      meta.isrc = lib.isrc ?? meta.isrc
    }
    return {
      meta,
      expectedDurationMs:
        row.kind === 'track' ? (row.durationMs ?? undefined) : catalogTrack?.durationMs,
      isrc: meta.isrc,
      // Named on the album's tracklist (by ISRC or title, not just position).
      onTracklist:
        row.kind === 'album' &&
        !!snap.albumTracks?.some((t) => (hint.isrc && t.isrc === hint.isrc) || isTrack(t)),
    }
  }

  /** Verify, de-duplicate, tag and place downloaded files. Throws on verification failure. */
  async function importFiles(
    row: DownloadRow,
    candidate: SourceCandidate,
    files: DownloadedFile[],
    workDir: string,
    range: QualityRange,
    musicRoot: string,
    manual = false,
  ): Promise<string[]> {
    const placed: string[] = []
    let rejected = 0
    // A release found by name alone (Usenet) can be another album with a
    // similar name -- "Finding Nemo" for "Finding Nemo: The Musical". Most
    // of its songs must be on the expected tracklist before anything lands.
    const expected = ((row.catalog ?? {}) as CatalogSnapshot).albumTracks?.length ?? 0
    if (row.kind === 'album' && !manual && expected >= 3 && files.length > 0) {
      let onList = 0
      for (const file of files) {
        if (metaFor(row, file, await probe(file.path)).onTracklist) onList++
      }
      if (onList * 2 < Math.min(files.length, expected)) {
        throw new Error(
          `${candidate.label}: only ${onList} of ${files.length} songs are on this album's tracklist`,
        )
      }
    }
    const various = await filedAsVarious(row)
    for (const file of files) {
      const probed = await probe(file.path)
      const credited =
        typeof candidate.ref.creditedArtist === 'string' ? candidate.ref.creditedArtist : undefined
      const { meta, expectedDurationMs, isrc } = metaFor(row, file, probed, credited, various)
      // A person chose this file: they've judged it's the song, whatever its length.
      let check = verifyDownloaded(probed, {
        range,
        expectedDurationMs: manual ? undefined : expectedDurationMs,
        sameRecording: !!isrc && file.hint?.isrc?.toUpperCase() === isrc.toUpperCase(),
      })
      if (check.ok) {
        const decoded = await decodesCleanly(file.path)
        if (!decoded.ok) check = decoded
      }
      // Fake lossless (an MP3 re-saved as FLAC) is common on Soulseek and
      // Usenet; count it as the lossy file it really is.
      let suspect = false
      if (
        check.ok &&
        (check.tier === 'lossless' || check.tier === 'hires') &&
        candidate.source !== 'deezer'
      ) {
        const tc = await looksTranscoded(file.path)
        if (tc?.suspect) {
          suspect = true
          check = inRange('standard', range)
            ? { ok: true, tier: 'standard' }
            : { ok: false, reason: 'labelled lossless, but made from a lossy file' }
        }
      }
      const upgradeFrom = (row.catalog as CatalogSnapshot | null)?.upgradeFromTier
      if (
        check.ok &&
        row.replacesPath &&
        upgradeFrom &&
        tierRank(check.tier) <= tierRank(upgradeFrom)
      ) {
        check = { ok: false, reason: `no better than the ${upgradeFrom} copy already owned` }
      }
      if (!check.ok) {
        if (row.kind === 'track') throw new Error(`${candidate.label}: ${check.reason}`)
        rejected++
        log(`skipping ${meta.title}: ${check.reason}`)
        continue
      }
      const matchKey = matchKeyFor(meta.artistName, meta.title)
      if (
        !row.replacesPath &&
        (await findOwnedTrack(deps.db, {
          isrc,
          matchKey,
          durationMs: probed.durationMs,
          onAlbum: wholeAlbumFor(row),
          presentOnly: manual,
        }))
      ) {
        log(`already own "${meta.artistName} - ${meta.title}", not importing a duplicate`)
        continue
      }
      // Deleted on purpose: an album download brings only its other songs.
      if (
        !row.replacesPath &&
        !manual &&
        (await isUnmonitored(deps.db, {
          isrc,
          matchKey,
          durationMs: probed.durationMs,
          onAlbum: wholeAlbumFor(row),
        }))
      ) {
        log(`"${meta.artistName} - ${meta.title}" was deleted before, not importing it`)
        continue
      }
      const ext = extname(file.path).slice(1).toLowerCase()
      // An upgrade keeps the replaced file's place: same name, new extension.
      const dest = row.replacesPath
        ? row.replacesPath.replace(/\.[^./]+$/, `.${ext}`)
        : await resolveLibraryPath(musicRoot, libraryRelativePath(meta, ext))
      const replacingSameFile = !!row.replacesPath && dest === row.replacesPath
      if (!replacingSameFile && (await exists(dest))) {
        log(`file already exists, skipping: ${dest}`)
        continue
      }
      // Plex lists only one of two files that differ in extension alone.
      const twin = row.replacesPath ? null : await sameNameSong(dest)
      if (twin) {
        log(`already there as ${basename(twin)}, skipping: ${dest}`)
        continue
      }
      const tagged = join(workDir, `tagged-${placed.length}${extname(file.path)}`)
      await writeTagged(file.path, tagged, meta, workDir)
      if (row.replacesPath && !(await exists(row.replacesPath))) throw new ReplacedFileGone()
      if (replacingSameFile) await rm(dest, { force: true })
      await moveFile(tagged, dest)
      if (row.replacesPath && !replacingSameFile) {
        // The upgrade landed under a new name (e.g. .mp3 -> .flac): retire the old file.
        await rm(row.replacesPath, { force: true })
        await deleteLibraryTrack(deps.db, row.replacesPath)
        log(`upgraded ${row.replacesPath} -> ${dest}`)
      }
      await upsertLibraryTrack(deps.db, {
        path: dest,
        artistName: meta.artistName,
        albumArtist: meta.albumArtist,
        albumTitle: meta.albumTitle,
        title: meta.title,
        matchKey,
        trackNumber: meta.trackNumber,
        discNumber: meta.discNumber,
        durationMs: probed.durationMs,
        isrc,
        codec: probed.codec,
        bitrateKbps: probed.bitrateKbps,
        bitDepth: probed.bitDepth,
        qualityTier: check.tier,
        source: candidate.source,
        downloadId: row.id,
        releaseGroupMbid: meta.releaseGroupMbid,
        albumArtistMbid: meta.albumArtistMbid,
        releaseYear: meta.year ? Number.parseInt(meta.year, 10) || undefined : undefined,
        suspectTranscode: suspect || undefined,
        upgradeCheckedAt: row.replacesPath ? new Date() : undefined,
      })
      placed.push(dest)
    }
    // An album where most files failed verification is the wrong release.
    if (row.kind === 'album' && rejected > files.length / 2) {
      throw new Error(
        `${candidate.label}: ${rejected} of ${files.length} files failed verification`,
      )
    }
    return placed
  }

  /**
   * After an album import, every song on the album that didn't land (failed
   * verification, missing from that release) is queued as a single -- so an
   * album never stays silently incomplete. The song that triggered the fetch
   * keeps its playlist link so the playlist still gets it.
   */
  async function completeAlbum(row: DownloadRow) {
    const snap = (row.catalog ?? {}) as CatalogSnapshot
    if (row.kind !== 'album' || !snap.albumTracks?.length) return 0
    const artist = snap.song?.artistName ?? row.artistName
    const fillsAlbum = wholeAlbumFor(row)
    const filing = (await filedAsVarious(row))
      ? { albumArtist: VARIOUS_ARTISTS, albumArtistMbid: VARIOUS_ARTISTS_MBID }
      : undefined
    let queued = 0
    for (const t of snap.albumTracks) {
      const key = {
        isrc: t.isrc,
        matchKey: matchKeyFor(t.artistName ?? artist, t.title),
        durationMs: t.durationMs,
        onAlbum: fillsAlbum,
      }
      if (await findOwnedTrack(deps.db, key)) continue
      if (await isUnmonitored(deps.db, key)) continue
      const isWanted = !!row.wantedTrackTitle && titleMatches(t.title, row.wantedTrackTitle)
      const res = await enqueueSingle(
        {
          // Each song under its own artist: a soundtrack's songs aren't all its composer's.
          artistName: t.artistName ?? artist,
          title: t.title,
          isrc: t.isrc,
          durationMs: t.durationMs,
          albumTitle: snap.album?.title,
        },
        {
          provider: snap.provider,
          album: snap.album,
          playlistId: isWanted ? row.playlistId : null,
          requestId: isWanted ? row.requestId : null,
          releaseDate: snap.album?.releaseDate,
          parentId: row.id,
          fillsAlbum,
          library: fillsAlbum
            ? {
                ...filing,
                albumTitle: plainAlbumTitle(fillsAlbum),
                trackNumber: t.trackNumber,
                discNumber: t.discNumber,
              }
            : filing,
        },
      )
      if (res.outcome === 'queued') queued++
    }
    if (queued > 0)
      log(`album "${row.title}" incomplete: queued ${queued} missing song(s) as singles`)
    return queued
  }

  // ----------------------------------------------------------------- worker

  /**
   * Nothing to fetch: the song, or every song of an album's tracklist, is
   * already in the library ('owned') or was deleted on purpose ('unmonitored').
   */
  async function nothingToFetch(row: DownloadRow): Promise<'owned' | 'unmonitored' | null> {
    const onAlbum = wholeAlbumFor(row)
    const tracks =
      row.kind === 'track'
        ? [row]
        : (((row.catalog ?? {}) as CatalogSnapshot).albumTracks ?? []).map((t) => ({
            ...t,
            artistName: t.artistName ?? row.artistName,
          }))
    if (tracks.length === 0) return null
    let result: 'owned' | 'unmonitored' = 'owned'
    for (const t of tracks) {
      const key = {
        isrc: t.isrc,
        matchKey: matchKeyFor(t.artistName, t.title),
        durationMs: t.durationMs,
        onAlbum,
      }
      if (await findOwnedTrack(deps.db, key)) continue
      if (!(await isUnmonitored(deps.db, key))) return null
      result = 'unmonitored'
    }
    return result
  }

  /** Try again soon, without using up an attempt. */
  async function pause(row: DownloadRow, reason: string) {
    await set(row, {
      status: 'failed',
      attempts: Math.max(0, row.attempts - 1),
      error: `Paused: ${reason}`,
      nextAttemptAt: new Date(Date.now() + OFFLINE_RETRY_MS),
    })
  }

  async function process(row: DownloadRow): Promise<void> {
    const paths = await deps.paths()
    if (!paths) {
      await set(row, { status: 'queued', attempts: Math.max(0, row.attempts - 1) })
      return
    }
    const workDir = join(paths.workRoot, `download-${row.id}`)
    const range = await deps.range()
    try {
      // Low disk: wait rather than fail half-way through a write.
      for (const dir of [paths.workRoot, paths.musicRoot]) {
        const free = await freeBytes(dir)
        if (free != null && free < MIN_FREE_BYTES) {
          await set(row, {
            status: 'failed',
            attempts: Math.max(0, row.attempts - 1),
            error: `Paused: less than 2 GB free on ${dir}`,
            nextAttemptAt: new Date(Date.now() + LOW_DISK_RETRY_MS),
          })
          return
        }
      }

      const snapshot = (row.catalog ?? {}) as CatalogSnapshot
      const pick = snapshot.manualPick
      // Songs that look gone may only be on a drive that's offline, so nothing
      // is fetched on its own until it's back. What a person asked for still is.
      const trouble = await deps.trouble?.()
      const asked = pick || snapshot.again || row.requestId != null
      if (trouble && (trouble.kind === 'folder' || !asked)) {
        await pause(row, trouble.reason)
        return
      }
      if (row.replacesPath && !(await exists(row.replacesPath))) {
        await pause(row, "the file to improve can't be found")
        return
      }
      if (pick) {
        await tryCandidates(row, [pick], workDir, range, paths.musicRoot, true)
        return
      }

      // Queued before the library knew about it (the first scan was still
      // running, or another download landed it since): nothing to fetch.
      const settled = row.replacesPath ? null : await nothingToFetch(row)
      if (settled === 'unmonitored') {
        // Deleted while it waited its turn.
        await set(row, { status: 'failed', error: 'Cancelled', nextAttemptAt: null })
        log(`"${row.artistName} - ${row.title}" was deleted, skipping the download`)
        return
      }
      if (settled === 'owned') {
        await set(row, {
          status: 'imported',
          files: [],
          completedAt: new Date(),
          error: 'Already in the library',
        })
        log(`already own "${row.artistName} - ${row.title}", skipping the download`)
        return
      }

      const wanted = wantedFor(row)
      const blocklist = new Set(row.blocklist ?? [])
      // An upgrade only downloads something better than the copy it replaces.
      const upgradeFrom = row.replacesPath
        ? (row.catalog as CatalogSnapshot | null)?.upgradeFromTier
        : undefined
      const found = await findCandidates(wanted, range, blocklist, upgradeFrom)
      const errors = found.errors
      const candidates = found.ranked
      if (row.replacesPath && candidates.length === 0 && errors.length === 0) {
        await set(row, {
          status: 'not_found',
          error: `No copy better than ${upgradeFrom ?? 'the current one'} yet; checking again next week`,
          nextAttemptAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
        })
        return
      }

      // Nothing found *because a source failed* is a retryable error, not a
      // genuine "nobody has it" -- don't fall back to the single or wait as
      // not_found on the strength of a broken search.
      if (candidates.length === 0 && errors.length > 0) {
        await set(row, {
          status: 'failed',
          error: `Search failed: ${errors.join('; ')}`,
          nextAttemptAt: retryAt(row.attempts),
        })
        return
      }

      if (candidates.length === 0) {
        const albumSnap = (row.catalog ?? {}) as CatalogSnapshot
        if (row.kind === 'album' && albumSnap.song) {
          // Original album first, then the single.
          const snap = albumSnap
          await set(row, {
            status: 'not_found',
            error:
              'Album not available from any source within the quality range; fetching the single instead',
            nextAttemptAt: null,
          })
          if (snap.song) {
            await enqueueSingle(snap.song, {
              provider: snap.provider,
              album: snap.album,
              playlistId: row.playlistId,
              requestId: row.requestId,
              releaseDate: snap.album?.releaseDate,
            })
          }
          return
        }
        await set(row, {
          status: 'not_found',
          error:
            blocklist.size > 0
              ? `No new candidates (${blocklist.size} already tried); checking again later`
              : 'Not available from any source within the quality range; checking again later',
          nextAttemptAt: retryAfterBotCheck(retryAt(row.attempts)),
        })
        return
      }

      await tryCandidates(
        row,
        candidates.slice(0, CANDIDATES_TRIED),
        workDir,
        range,
        paths.musicRoot,
        false,
      )
    } catch (err) {
      await set(row, { status: 'failed', error: errMsg(err), nextAttemptAt: retryAt(row.attempts) })
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Downloads and imports the first candidate that works; marks the row failed when none does. */
  async function tryCandidates(
    row: DownloadRow,
    candidates: SourceCandidate[],
    workDir: string,
    range: QualityRange,
    musicRoot: string,
    manual: boolean,
  ): Promise<void> {
    const blocklist = new Set(row.blocklist ?? [])
    let lastError = ''
    let botCheck = ''
    for (const candidate of candidates) {
      // Refused a moment ago: its other copies would be too.
      if (botCheck && health.isSidelined(candidate.source)) continue
      await rm(workDir, { recursive: true, force: true })
      await mkdir(workDir, { recursive: true })
      try {
        await set(row, {
          status: 'downloading',
          source: candidate.source,
          candidate: { label: candidate.label, tier: candidate.tier, ...candidate.ref },
          qualityTier: candidate.tier,
          progress: 0,
          error: null,
        })
        const source = (await deps.sources()).find((s) => s.id === candidate.source)
        if (!source) throw new Error(`${candidate.source} is turned off`)
        let lastReported = 0
        const files = await source.download(candidate, workDir, (pct) => {
          if (pct - lastReported >= 10 || pct === 100) {
            lastReported = pct
            void set(row, { progress: pct })
          }
        })
        health.recordDownloaded(candidate.source)
        await set(row, { status: 'importing', progress: 100 })
        const placed = await importFiles(row, candidate, files, workDir, range, musicRoot, manual)
        // Remember the art actually embedded, for the Requests/Library pages
        // (singles often have no catalog album cover).
        const embeddedCover = files.find((f) => f.hint?.coverUrl)?.hint?.coverUrl
        await set(row, {
          status: 'imported',
          files: placed,
          ...(embeddedCover && !(row.catalog as CatalogSnapshot | null)?.album?.coverUrl
            ? { catalog: { ...withoutPick(row), coverUrl: embeddedCover } }
            : manual
              ? { catalog: withoutPick(row) }
              : {}),
          completedAt: new Date(),
          error: placed.length === 0 ? 'Already in the library' : null,
        })
        log(
          `imported ${placed.length} file(s) for "${row.artistName} - ${row.title}" via ${candidate.label}`,
        )
        if (placed.length > 0) await deps.onImported?.(row, placed)
        await completeAlbum(row).catch((err) =>
          log(`could not queue the rest of "${row.title}": ${errMsg(err)}`),
        )
        return
      } catch (err) {
        if (err instanceof ReplacedFileGone) {
          await pause(row, "the file to improve can't be found")
          return
        }
        lastError = errMsg(err)
        log(`candidate failed (${candidate.label}): ${lastError}`)
        if (err instanceof BotCheckError) {
          // The copy is fine: pause the source and keep the copy for later.
          botCheck = lastError
          health.recordBotCheck(candidate.source, lastError)
          continue
        }
        // Never retry this exact peer/file/stream for this download again.
        blocklist.add(candidateKey(candidate))
        await set(row, { blocklist: [...blocklist] })
      }
    }
    if (botCheck && !manual) {
      await set(row, {
        status: 'failed',
        error: `${botCheck}; trying again in a few hours`,
        nextAttemptAt: retryAfterBotCheck(retryAt(row.attempts), true),
      })
      return
    }
    await set(row, {
      status: 'failed',
      // The choice is used once; automatic searching takes over again.
      ...(manual
        ? { error: `Your choice failed: ${lastError}`, catalog: withoutPick(row) }
        : { error: lastError }),
      nextAttemptAt: retryAt(row.attempts),
    })
  }

  function withoutPick(row: DownloadRow): Record<string, unknown> {
    const { manualPick: _pick, ...rest } = (row.catalog ?? {}) as CatalogSnapshot
    return rest
  }

  /**
   * When to look again for a song a paused source may have: once the pause is
   * over, not in a week. `waits`: only that source had it, so sooner is no use.
   */
  function retryAfterBotCheck(planned: Date, waits = false): Date {
    const ends = Object.values(health.snapshot())
      .filter((s) => s.botCheck && s.sidelinedUntil)
      .map((s) => Date.parse(s.sidelinedUntil as string))
      .filter((t) => t > Date.now())
    if (ends.length === 0) return planned
    const end = Math.max(...ends)
    return waits || planned.getTime() > end ? new Date(end) : planned
  }

  function retryAt(attempts: number): Date {
    return nextRetryAt(attempts)
  }

  async function loop(slot: number) {
    while (!stopRequested) {
      let row: DownloadRow | null = null
      try {
        // Don't claim work while disabled -- queued rows simply wait.
        if (deps.hold?.() || !(await deps.paths())) {
          await new Promise((r) => setTimeout(r, POLL_IDLE_MS * 6))
          continue
        }
        row = await claimNextDownload(deps.db)
      } catch (err) {
        log(`claim failed (slot ${slot}): ${errMsg(err)}`)
      }
      if (!row) {
        await new Promise((r) => setTimeout(r, POLL_IDLE_MS))
        continue
      }
      deps.onChange?.({ ...row })
      await process(row)
    }
  }

  return {
    planMissingSong,
    planAlbumByTitle,
    planCatalogAlbum,
    planUpgrade,
    planSongAgain,

    /** Starts the worker slots; requeues anything a previous process left mid-flight. */
    async start() {
      if (running) return
      running = true
      stopRequested = false
      const requeued = await requeueInFlightDownloads(deps.db)
      if (requeued > 0) log(`requeued ${requeued} interrupted download(s)`)
      const paths = await deps.paths().catch(() => null)
      if (paths) {
        const cleaned = await cleanWorkRoot(paths.workRoot)
        if (cleaned > 0) log(`removed ${cleaned} leftover temp folder(s)`)
      }
      for (let i = 0; i < (deps.concurrency ?? 2); i++) {
        const p = loop(i).finally(() => active.delete(p))
        active.add(p)
      }
    },

    async stop() {
      stopRequested = true
      await Promise.all(active)
      running = false
    },

    /** Exposed for tests and the admin "run now" action. */
    processOne: process,

    /** Per-source circuit-breaker state for the UI / Library Health. */
    sourceHealth: () => health.snapshot(),
    resetSourceHealth: (id?: Parameters<SourceHealth['reset']>[0]) => health.reset(id),
  }
}

export type Downloader = ReturnType<typeof createDownloader>
