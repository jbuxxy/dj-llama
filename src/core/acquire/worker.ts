import { mkdir, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Catalog, CatalogAlbum, CatalogTrack } from '@/core/catalog'
import { artistCreditMatches, matchKeyFor, titleMatches } from '@/core/catalog/match'
import { albumTier } from '@/core/catalog/original-album'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import {
  claimNextDownload,
  type DownloadRow,
  enqueueDownload,
  findOwnedTrack,
  MAX_ATTEMPTS,
  requeueInFlightDownloads,
  updateDownload,
  upsertLibraryTrack,
} from '@/db/queries/downloads'
import {
  exists,
  libraryRelativePath,
  moveFile,
  probe,
  resolveLibraryPath,
  type TrackMeta,
  verifyDownloaded,
  writeTagged,
} from './import'
import { isPreferred, type QualityRange, rankByQuality, sourceCanSatisfy } from './quality'
import type { AcquireSource, DownloadedFile, SourceCandidate, Wanted } from './types'

// The built-in downloader: plans what to fetch for a missing song (original
// album first, then the single), and a worker that claims queued downloads,
// picks a source by the quality slider, downloads, verifies, tags and files
// them into the library.

const POLL_IDLE_MS = 5_000
const CANDIDATES_TRIED = 3
const RETRY_BASE_MS = 30 * 60_000 // 30 min, doubling per attempt

export type DownloaderDeps = {
  db: Database
  catalog: Catalog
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
  /** Files landed in the library: trigger a Plex scan / playlist re-push. */
  onImported?: (row: DownloadRow, files: string[]) => Promise<void>
  /** Any status/progress change (realtime UI). */
  onChange?: (
    row: Pick<DownloadRow, 'id' | 'status' | 'progress' | 'error'> & Partial<DownloadRow>,
  ) => void
  log?: (msg: string) => void
}

type CatalogSnapshot = {
  provider?: string
  album?: CatalogAlbum | null
  albumTracks?: Array<
    Pick<CatalogTrack, 'title' | 'trackNumber' | 'discNumber' | 'isrc' | 'durationMs'>
  >
  // The single-song fallback when the album can't be found anywhere.
  song?: {
    artistName: string
    title: string
    isrc?: string
    durationMs?: number
    albumTitle?: string
  }
}

/**
 * Apple titles singles/EPs "Song - Single" / "Song - EP"; Lidarr (and the
 * existing library) use the plain release title.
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

export function createDownloader(deps: DownloaderDeps) {
  const log = deps.log ?? ((m: string) => console.log(`[downloader] ${m}`))
  let running = false
  let stopRequested = false
  const active = new Set<Promise<void>>()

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
    playlistId?: number | null
    requestId?: number | null
  }): Promise<{
    outcome: 'owned' | 'queued' | 'already-queued'
    downloadId?: number
    kind?: 'album' | 'track'
  }> {
    const resolved = await deps.catalog.resolveRecording(wanted)
    const isrc = resolved?.isrc
    const durationMs = wanted.durationMs ?? resolved?.track.durationMs

    const owned = await findOwnedTrack(deps.db, {
      isrc,
      matchKey: matchKeyFor(wanted.artistName, wanted.title),
      durationMs,
    })
    if (owned) return { outcome: 'owned' }

    const song = {
      artistName: wanted.artistName,
      title: wanted.title,
      isrc,
      durationMs,
      albumTitle: resolved?.originalAlbum?.title,
    }
    const album = resolved?.originalAlbum
    // Original album first -- unless the "album" is itself just the single.
    if (album && albumTier(album) !== 1) {
      const albumTracks = await deps.catalog.albumTracks(album)
      const snapshot: CatalogSnapshot = {
        provider: resolved?.provider,
        album,
        albumTracks: albumTracks.map((t) => ({
          title: t.title,
          trackNumber: t.trackNumber,
          discNumber: t.discNumber,
          isrc: t.isrc,
          durationMs: t.durationMs,
        })),
        song,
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
    },
  ) {
    const { row, created } = await enqueueDownload(deps.db, {
      kind: 'track',
      artistName: song.artistName,
      title: song.title,
      albumTitle: song.albumTitle ?? ctx.album?.title,
      isrc: song.isrc,
      durationMs: song.durationMs,
      releaseDate: ctx.releaseDate,
      catalog: { provider: ctx.provider, album: ctx.album ?? null, song } as Record<
        string,
        unknown
      >,
      playlistId: ctx.playlistId,
      requestId: ctx.requestId,
    })
    return {
      outcome: created ? ('queued' as const) : ('already-queued' as const),
      downloadId: row.id,
      kind: 'track' as const,
    }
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
  ): Promise<{ ranked: Array<SourceCandidate & { sourcePriority: number }>; errors: string[] }> {
    const sources = await deps.sources()
    const all: Array<SourceCandidate & { sourcePriority: number }> = []
    const errors: string[] = []
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i] as AcquireSource
      try {
        if (!sourceCanSatisfy(await source.deliverable(), range)) continue
        const found = (await source.search(wanted)).map((c) => ({ ...c, sourcePriority: i }))
        all.push(...found)
        if (found.some((c) => isPreferred(c.tier, range))) break
      } catch (err) {
        errors.push(`${source.id}: ${errMsg(err)}`)
        log(
          `${source.id} search failed for "${wanted.artistName} - ${wanted.title}": ${errMsg(err)}`,
        )
      }
    }
    return { ranked: rankByQuality(all, range), errors }
  }

  // ----------------------------------------------------------------- import

  function metaFor(
    row: DownloadRow,
    file: DownloadedFile,
    probed: Awaited<ReturnType<typeof probe>>,
  ): {
    meta: TrackMeta
    expectedDurationMs?: number
    isrc?: string
  } {
    const snap = (row.catalog ?? {}) as CatalogSnapshot
    const album = snap.album ?? null
    const hint = file.hint ?? {}
    const tagTitle = probed.tags.title
    const title = hint.title ?? tagTitle ?? row.title
    const trackNo = hint.trackNumber ?? (Number.parseInt(probed.tags.track ?? '', 10) || undefined)

    // Match the file to the catalog tracklist (album fetches) for the
    // authoritative title/number/ISRC/length.
    let catalogTrack: CatalogSnapshot['albumTracks'] extends Array<infer T> | undefined
      ? T | undefined
      : never
    if (row.kind === 'album' && snap.albumTracks) {
      catalogTrack =
        (hint.isrc ? snap.albumTracks.find((t) => t.isrc === hint.isrc) : undefined) ??
        snap.albumTracks.find((t) => titleMatches(title, t.title)) ??
        (trackNo != null
          ? snap.albumTracks.find(
              (t) => t.trackNumber === trackNo && (t.discNumber ?? 1) === (hint.discNumber ?? 1),
            )
          : undefined)
    }
    const discCount = snap.albumTracks
      ? Math.max(1, ...snap.albumTracks.map((t) => t.discNumber ?? 1))
      : undefined

    const meta: TrackMeta = {
      artistName: row.kind === 'track' ? row.artistName : (hint.artistName ?? row.artistName),
      albumArtist: libraryAlbumArtist(
        album?.artistName ?? (row.kind === 'album' ? row.artistName : undefined),
        snap.song?.artistName ?? row.artistName,
      ),
      albumTitle: plainAlbumTitle(album?.title ?? hint.albumTitle ?? row.albumTitle ?? row.title),
      title: catalogTrack?.title ?? (row.kind === 'track' ? row.title : title),
      trackNumber: catalogTrack?.trackNumber ?? trackNo,
      discNumber: catalogTrack?.discNumber ?? hint.discNumber,
      discCount,
      year: album?.releaseDate ?? row.releaseDate ?? hint.releaseDate ?? undefined,
      isrc:
        catalogTrack?.isrc ??
        hint.isrc ??
        (row.kind === 'track' ? (row.isrc ?? undefined) : undefined),
      coverUrl: album?.coverUrl ?? hint.coverUrl,
    }
    return {
      meta,
      expectedDurationMs:
        row.kind === 'track' ? (row.durationMs ?? undefined) : catalogTrack?.durationMs,
      isrc: meta.isrc,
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
  ): Promise<string[]> {
    const placed: string[] = []
    let rejected = 0
    for (const file of files) {
      const probed = await probe(file.path)
      const { meta, expectedDurationMs, isrc } = metaFor(row, file, probed)
      const check = verifyDownloaded(probed, { range, expectedDurationMs })
      if (!check.ok) {
        if (row.kind === 'track') throw new Error(`${candidate.label}: ${check.reason}`)
        rejected++
        log(`skipping ${meta.title}: ${check.reason}`)
        continue
      }
      const matchKey = matchKeyFor(meta.artistName, meta.title)
      if (await findOwnedTrack(deps.db, { isrc, matchKey, durationMs: probed.durationMs })) {
        log(`already own "${meta.artistName} - ${meta.title}", not importing a duplicate`)
        continue
      }
      const ext = extname(file.path).slice(1).toLowerCase()
      const dest = await resolveLibraryPath(musicRoot, libraryRelativePath(meta, ext))
      if (await exists(dest)) {
        log(`file already exists, skipping: ${dest}`)
        continue
      }
      const tagged = join(workDir, `tagged-${placed.length}${extname(file.path)}`)
      await writeTagged(file.path, tagged, meta, workDir)
      await moveFile(tagged, dest)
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

  // ----------------------------------------------------------------- worker

  async function process(row: DownloadRow): Promise<void> {
    const paths = await deps.paths()
    if (!paths) {
      await set(row, { status: 'queued', attempts: Math.max(0, row.attempts - 1) })
      return
    }
    const workDir = join(paths.workRoot, `download-${row.id}`)
    const range = await deps.range()
    try {
      const wanted = wantedFor(row)
      const { ranked: candidates, errors } = await findCandidates(wanted, range)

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
        if (row.kind === 'album') {
          // Original album first, then the single.
          const snap = (row.catalog ?? {}) as CatalogSnapshot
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
          error: 'Not available from any source within the quality range',
          nextAttemptAt: retryAt(row.attempts),
        })
        return
      }

      let lastError = ''
      for (const candidate of candidates.slice(0, CANDIDATES_TRIED)) {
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
          const source = (await deps.sources()).find(
            (s) => s.id === candidate.source,
          ) as AcquireSource
          let lastReported = 0
          const files = await source.download(candidate, workDir, (pct) => {
            if (pct - lastReported >= 10 || pct === 100) {
              lastReported = pct
              void set(row, { progress: pct })
            }
          })
          await set(row, { status: 'importing', progress: 100 })
          const placed = await importFiles(row, candidate, files, workDir, range, paths.musicRoot)
          await set(row, {
            status: 'imported',
            files: placed,
            completedAt: new Date(),
            error: placed.length === 0 ? 'Already in the library' : null,
          })
          log(
            `imported ${placed.length} file(s) for "${row.artistName} - ${row.title}" via ${candidate.label}`,
          )
          if (placed.length > 0) await deps.onImported?.(row, placed)
          return
        } catch (err) {
          lastError = errMsg(err)
          log(`candidate failed (${candidate.label}): ${lastError}`)
        }
      }
      await set(row, { status: 'failed', error: lastError, nextAttemptAt: retryAt(row.attempts) })
    } catch (err) {
      await set(row, { status: 'failed', error: errMsg(err), nextAttemptAt: retryAt(row.attempts) })
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  function retryAt(attempts: number): Date | null {
    if (attempts >= MAX_ATTEMPTS) return null
    return new Date(Date.now() + RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1))
  }

  async function loop(slot: number) {
    while (!stopRequested) {
      let row: DownloadRow | null = null
      try {
        // Don't claim work while disabled -- queued rows simply wait.
        if (!(await deps.paths())) {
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

    /** Starts the worker slots; requeues anything a previous process left mid-flight. */
    async start() {
      if (running) return
      running = true
      stopRequested = false
      const requeued = await requeueInFlightDownloads(deps.db)
      if (requeued > 0) log(`requeued ${requeued} interrupted download(s)`)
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
  }
}

export type Downloader = ReturnType<typeof createDownloader>
