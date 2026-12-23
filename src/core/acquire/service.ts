import { dirname } from 'node:path'
import { type CatalogAlbum, type CatalogTrack, createCatalog } from '@/core/catalog'
import {
  findArtistByName,
  getAlbum as getCatalogAlbum,
  getArtist as getCatalogArtist,
  parseCatalogId,
} from '@/core/catalog/browse'
import { artistCreditMatches } from '@/core/catalog/match'
import { createAppleCatalogProvider } from '@/core/catalog/providers/apple'
import { createDeezerCatalogProvider } from '@/core/catalog/providers/deezer'
import { createYoutubeCatalogProvider } from '@/core/catalog/providers/youtube'
import { createPlexClient } from '@/core/clients/plex'
import { createDownloaderTarget } from '@/core/targets/downloader'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import {
  cancelArtistDownloads,
  cancelDownloadForRequest,
  type DownloadRow,
  followArtist,
  listFollowedArtists,
  listUpgradeCandidates,
  markFollowChecked,
  markUpgradeChecked,
  otherArtistRequestOpen,
  unfollowArtist,
} from '@/db/queries/downloads'
import { createRequest, findOpenRequest } from '@/db/queries/requests'
import { getSettings } from '@/db/queries/settings'
import { getOwnerUserId } from '@/db/queries/users'
import { createManualSearch } from './manual-search'
import { isNewMusic } from './new-releases'
import { detectPlexMusicFolder, localFolders, toPlexPath } from './plex-folder'
import { createPlexPacing } from './plex-pacing'
import { QUALITY_TIERS, type QualityRange, type QualityTier, tierRank } from './quality'
import { createSourceHealth, isSourceProblem } from './resilience'
import { createDeezerSource } from './sources/deezer'
import { createSlskdSource } from './sources/slskd'
import { createTorrentSource } from './sources/torrent'
import { createUsenetSource } from './sources/usenet'
import { createYoutubeSource } from './sources/youtube'
import { type AcquireSource, completeSourceOrder, type SourceId } from './types'
import { createDownloader } from './worker'

// Builds the built-in downloader from the live settings row: which sources
// are configured (in the admin's order), the quality slider, and paths. The
// worker re-reads these per job, so toggling it in Settings or pasting a new
// Deezer ARL takes effect without a restart.

// A healthy Plex answers /identity in milliseconds; on the bad morning it took
// 10-20 s or timed out.
const PLEX_PING_TIMEOUT_MS = 5_000

type Settings = NonNullable<Awaited<ReturnType<typeof getSettings>>>

// How often every enabled source gets a direct connection test, so a broken
// getter is noticed even when nothing is downloading.
const SOURCE_CHECK_MS = 10 * 60_000

export const SOURCE_NAMES: Record<SourceId, string> = {
  deezer: 'Deezer',
  soulseek: 'Soulseek',
  usenet: 'Usenet',
  torrent: 'Torrents',
  youtube: 'YouTube',
}

/** A getter that's down or needs a person, in the shape the UI and notifications use. */
export type SourceAlert = {
  source: SourceId
  name: string
  /** 'login': a person has to fix credentials. 'unreachable': down or not answering. */
  kind: 'login' | 'unreachable'
  message: string
  since?: string
  retryAt?: string
  lastCheckedAt?: string
}

export function createDownloaderService(deps: {
  db: Database
  /** Re-run an imported playlist so newly downloaded songs get added to it. */
  resyncPlaylist: (playlistId: number) => Promise<void>
  /**
   * True while scheduled or manual playlist runs are working through Plex.
   * New downloads wait so their imports don't add to that load.
   */
  playlistsBusy?: () => boolean
  /** A getter just went down, or came back (for push notifications). */
  onSourceAlert?: (change: { alert: SourceAlert; status: 'down' | 'recovered' }) => void
}) {
  // Apple Music first (the best data); Deezer, then YouTube Music, answer
  // whenever Apple errors, has nothing, or is sitting out a rate-limit
  // cooldown (clients/apple-music.ts).
  const catalog = createCatalog([
    createAppleCatalogProvider(),
    createDeezerCatalogProvider(),
    createYoutubeCatalogProvider(),
  ])
  const interactiveCatalog = catalog
  const sourceHealth = createSourceHealth()

  // Source instances hold sessions (Deezer login); rebuild only when their
  // config changes.
  let cache: { key: string; sources: Map<SourceId, AcquireSource> } | null = null

  function sourcesFor(s: Settings): Map<SourceId, AcquireSource> {
    const key = JSON.stringify([
      s.deezerArl,
      s.slskdUrl,
      s.slskdApiKey,
      s.slskdDownloadsPath,
      s.prowlarrUrl,
      s.prowlarrApiKey,
      s.sabnzbdUrl,
      s.sabnzbdApiKey,
      s.sabnzbdCategory,
      s.usenetDownloadsPath,
      s.qbittorrentUrl,
      s.qbittorrentUsername,
      s.qbittorrentPassword,
      s.qbittorrentCategory,
    ])
    if (cache?.key === key) return cache.sources
    // Config changed (e.g. a fresh Deezer ARL): give every source a clean slate.
    if (cache) sourceHealth.reset()
    const map = new Map<SourceId, AcquireSource>()
    if (s.deezerArl) map.set('deezer', createDeezerSource({ arl: s.deezerArl }))
    if (s.slskdUrl && s.slskdDownloadsPath) {
      map.set(
        'soulseek',
        createSlskdSource({
          baseUrl: s.slskdUrl,
          apiKey: s.slskdApiKey ?? undefined,
          downloadsDir: s.slskdDownloadsPath,
        }),
      )
    }
    if (s.prowlarrUrl && s.prowlarrApiKey && s.sabnzbdUrl && s.sabnzbdApiKey) {
      map.set(
        'usenet',
        createUsenetSource({
          prowlarrUrl: s.prowlarrUrl,
          prowlarrApiKey: s.prowlarrApiKey,
          sabnzbdUrl: s.sabnzbdUrl,
          sabnzbdApiKey: s.sabnzbdApiKey,
          category: s.sabnzbdCategory || 'djllama',
          downloadsPath: s.usenetDownloadsPath ?? undefined,
        }),
      )
    }
    if (s.prowlarrUrl && s.prowlarrApiKey && s.qbittorrentUrl) {
      map.set(
        'torrent',
        createTorrentSource({
          prowlarrUrl: s.prowlarrUrl,
          prowlarrApiKey: s.prowlarrApiKey,
          qbittorrentUrl: s.qbittorrentUrl,
          qbittorrentUsername: s.qbittorrentUsername ?? undefined,
          qbittorrentPassword: s.qbittorrentPassword ?? undefined,
          category: s.qbittorrentCategory || 'djllama',
        }),
      )
    }
    map.set('youtube', createYoutubeSource())
    cache = { key, sources: map }
    return map
  }

  async function settings(): Promise<Settings | null> {
    return (await getSettings(deps.db)) ?? null
  }

  // Scans and re-syncs are batched and spaced out so a burst of imports
  // can't swamp Plex (plex-pacing.ts).
  const pacing = createPlexPacing({
    async scan(section, folder) {
      const s = await settings()
      if (!s?.plexAdminUrl || !s.plexAdminToken) return
      await createPlexClient(s.plexAdminUrl, s.plexAdminToken).refreshSectionPath(section, folder)
    },
    resync: (playlistId) => deps.resyncPlaylist(playlistId),
    async healthy() {
      const s = await settings()
      if (!s?.plexAdminUrl || !s.plexAdminToken) return true
      const res = await fetch(`${s.plexAdminUrl.replace(/\/+$/, '')}/identity`, {
        headers: { 'X-Plex-Token': s.plexAdminToken, Accept: 'application/json' },
        signal: AbortSignal.timeout(PLEX_PING_TIMEOUT_MS),
      })
      return res.ok
    },
  })

  // Where Plex sees DJ Llama's music folder: the admin's override if set,
  // otherwise detected by matching artist folders (plex-folder.ts). Cached;
  // a miss is retried sooner in case the folder was just empty.
  type PlexFolderStatus = {
    plexPath: string | null
    sectionKeys: string[]
    sectionTitle?: string
    source: 'manual' | 'detected' | 'none'
    problem?: string
  }
  let plexFolderCache: { key: string; at: number; value: PlexFolderStatus } | null = null

  async function plexFolder(s: Settings, fresh = false): Promise<PlexFolderStatus> {
    if (!s.plexAdminUrl || !s.plexAdminToken) {
      return { plexPath: null, sectionKeys: [], source: 'none', problem: 'Plex is not connected.' }
    }
    if (!s.musicRootPath) {
      return { plexPath: null, sectionKeys: [], source: 'none', problem: 'No music folder set.' }
    }
    const key = JSON.stringify([s.plexAdminUrl, s.musicRootPath, s.plexMusicRootPath])
    const ttl = plexFolderCache?.value.plexPath ? 6 * 60 * 60_000 : 10 * 60_000
    if (!fresh && plexFolderCache?.key === key && Date.now() - plexFolderCache.at < ttl) {
      return plexFolderCache.value
    }
    const plex = createPlexClient(s.plexAdminUrl, s.plexAdminToken)
    let value: PlexFolderStatus
    try {
      const sections = await plex.getMusicSections()
      if (s.plexMusicRootPath) {
        const manual = s.plexMusicRootPath.replace(/\/+$/, '')
        const owning = sections.filter((sec) =>
          sec.locations.some((l) => manual === l || manual.startsWith(`${l.replace(/\/+$/, '')}/`)),
        )
        value = {
          plexPath: manual,
          sectionKeys: owning.length ? owning.map((x) => x.key) : (s.plexMusicSectionIds ?? []),
          sectionTitle: owning[0]?.title,
          source: 'manual',
        }
      } else {
        const match = await detectPlexMusicFolder({
          local: await localFolders(s.musicRootPath).catch(() => []),
          sections,
          listPlexFolders: plex.listFolders,
        })
        value = match
          ? {
              plexPath: match.plexPath,
              sectionKeys: [match.sectionKey],
              sectionTitle: match.sectionTitle,
              source: 'detected',
            }
          : {
              plexPath: null,
              sectionKeys: [],
              source: 'none',
              problem:
                "Couldn't find this folder in any Plex music library yet. New music still arrives; Plex just picks it up on its next scheduled scan.",
            }
      }
    } catch (err) {
      value = { plexPath: null, sectionKeys: [], source: 'none', problem: `Plex: ${errMsg(err)}` }
    }
    plexFolderCache = { key, at: Date.now(), value }
    return value
  }

  async function scanInPlex(s: Settings, files: string[]) {
    const target = await plexFolder(s)
    if (!target.plexPath || !s.musicRootPath) return
    const folders = new Set(
      files.map((f) =>
        toPlexPath(dirname(f), s.musicRootPath as string, target.plexPath as string),
      ),
    )
    for (const folder of folders) {
      for (const section of target.sectionKeys) pacing.queueScan(section, folder)
    }
  }

  const downloader = createDownloader({
    db: deps.db,
    catalog,
    sourceHealth,
    concurrency: 2,
    hold: () => deps.playlistsBusy?.() ?? false,
    async sources() {
      const s = await settings()
      if (!s) return []
      const map = sourcesFor(s)
      const off = new Set(s.downloaderDisabledSources ?? [])
      return completeSourceOrder(s.downloaderSourceOrder)
        .filter((id) => !off.has(id))
        .map((id) => map.get(id as SourceId))
        .filter((src): src is AcquireSource => !!src)
    },
    async range(): Promise<QualityRange> {
      const s = await settings()
      return {
        minimum: (s?.qualityMinimum ?? 'standard') as QualityTier,
        preferred: (s?.qualityPreferred ?? 'high') as QualityTier,
        maximum: (s?.qualityMaximum ?? 'lossless') as QualityTier,
      }
    },
    async paths() {
      const s = await settings()
      if (!s?.downloaderEnabled || !s.musicRootPath) return null
      return {
        musicRoot: s.musicRootPath,
        workRoot: s.downloaderWorkPath || '/downloads/djllama',
      }
    },
    async onImported(row: DownloadRow, files: string[]) {
      const s = await settings()
      if (s) await scanInPlex(s, files)
      if (row.playlistId) pacing.scheduleResync(row.playlistId)
    },
  })

  // Album/artist requests and recommendation approvals (core/targets/downloader.ts).
  const target = createDownloaderTarget({
    planAlbumByTitle: (req) => downloader.planAlbumByTitle(req),
    async planCatalogAlbum({ catalogAlbumId, artistMbid, requestId, requestedByUserId }) {
      const found = await getCatalogAlbum(catalogAlbumId)
      if (!found) return { outcome: 'unknown' }
      const [provider, rawId] = parseCatalogId(catalogAlbumId) ?? ['apple', catalogAlbumId]
      const a = found.album
      const album: CatalogAlbum = {
        provider,
        id: rawId,
        title: a.title,
        artistName: a.artistName,
        releaseDate: a.releaseDate,
        upc: a.upc,
        isCompilation: a.kind === 'compilation',
        isSingle: a.kind === 'single',
        trackCount: a.trackCount,
        coverUrl: a.coverUrl,
      }
      const tracks: CatalogTrack[] = found.tracks.map((t) => ({
        provider,
        id: t.id,
        title: t.title,
        artistName: t.artistName,
        isrc: t.isrc,
        durationMs: t.durationMs,
        trackNumber: t.trackNumber,
        discNumber: t.discNumber,
        album,
      }))
      return downloader.planCatalogAlbum(
        album,
        { artistMbid, requestId, requestedByUserId },
        tracks,
      )
    },
    // From Apple Music (Deezer when Apple has nothing): studio albums and
    // EPs; an artist with only singles (common for new acts) gets those.
    async studioAlbums(artist) {
      const id = artist.catalogId ?? (await findArtistByName(artist.name))?.id
      if (!id) return []
      const releases = (await getCatalogArtist(id))?.albums ?? []
      const pick = (kinds: string[]) =>
        releases
          .filter((r) => kinds.includes(r.kind))
          .map((r) => ({ catalogAlbumId: r.id, title: r.title }))
      const studio = pick(['album', 'ep'])
      return studio.length > 0 ? studio : pick(['single'])
    },
    follow: (artist, userId, opts) => followArtist(deps.db, artist, userId, opts),
    unfollow: (key) => unfollowArtist(deps.db, key),
    cancelDownload: (id, requestId) => cancelDownloadForRequest(deps.db, id, requestId),
    cancelArtistDownloads: (artist) => cancelArtistDownloads(deps.db, artist),
    otherArtistRequestOpen: (name, requestId) => otherArtistRequestOpen(deps.db, name, requestId),
    async testConnection() {
      const results = Object.values(await testSourcesNow())
      const ok = results.filter((r) => r.success).length
      return {
        success: ok > 0,
        message: `${ok} of ${results.length} download sources working`,
      }
    },
  })

  // Followed artists ("new releases only" approvals): once a day, queue any
  // album or EP released since the follow. Apple lists new releases the day
  // they're out; MusicBrainz often lags by weeks.
  const FOLLOW_CHECK_MS = 24 * 60 * 60_000
  async function checkFollowedArtists(): Promise<number> {
    if (!(await settings())?.downloaderEnabled) return 0
    const today = new Date().toISOString().slice(0, 10)
    let queued = 0
    let asked = 0
    for (const f of await listFollowedArtists(deps.db)) {
      if (f.lastCheckedAt && Date.now() - f.lastCheckedAt.getTime() < FOLLOW_CHECK_MS) continue
      try {
        const since = f.followedAt.toISOString().slice(0, 10)
        const fresh = (await catalog.artistAlbums(f.artistName)).filter(
          (a) =>
            !!a.releaseDate &&
            a.releaseDate > since &&
            a.releaseDate <= today &&
            isNewMusic(a) &&
            artistCreditMatches(a.artistName, f.artistName),
        )
        for (const album of fresh) {
          if (f.newReleases === 'ask') {
            if (await askForNewRelease(f, album)) asked++
            continue
          }
          const res = await downloader.planCatalogAlbum(album, {
            artistMbid: f.artistMbid ?? undefined,
            requestedByUserId: f.userId,
          })
          if (res.outcome === 'queued') {
            queued++
            console.log(`[downloader] new release from ${f.artistName}: ${album.title}`)
          }
        }
        await markFollowChecked(deps.db, f.id)
      } catch (err) {
        console.warn(`[downloader] new-release check for ${f.artistName} failed:`, errMsg(err))
      }
    }
    if (asked > 0) console.log(`[downloader] ${asked} new release(s) waiting for approval`)
    return queued
  }

  /**
   * A followed artist's new release, for a follow that asks first: a pending
   * album request an admin approves on the Requests page (once per album).
   */
  async function askForNewRelease(
    f: { artistName: string; artistMbid: string | null; userId: number | null },
    album: CatalogAlbum,
  ): Promise<boolean> {
    const userId = f.userId ?? (await getOwnerUserId(deps.db))
    if (!userId) return false
    const catalogAlbumId = `${album.provider}:${album.id}`
    const existing = await findOpenRequest(deps.db, userId, {
      kind: 'album',
      artistMbid: f.artistMbid ?? '',
      catalogAlbumId,
    })
    if (existing) return false
    await createRequest(deps.db, {
      requestedByUserId: userId,
      kind: 'album',
      artistMbid: f.artistMbid ?? '',
      artistName: album.artistName,
      albumTitle: album.title,
      catalogAlbumId,
      coverUrl: album.coverUrl,
    })
    return true
  }

  // Upgrades: files below the preferred quality get a better copy when one
  // appears (checked weekly per file, a bounded number per day).
  const UPGRADES_PER_RUN = 50
  async function planUpgrades(): Promise<number> {
    const s = await settings()
    if (!s?.downloaderEnabled || !s.upgradesEnabled || !s.musicRootPath) return 0
    const preferred = (s.qualityPreferred ?? 'high') as QualityTier
    const belowTiers = QUALITY_TIERS.filter((t) => tierRank(t) < tierRank(preferred))
    const tracks = await listUpgradeCandidates(deps.db, {
      musicRoot: s.musicRootPath,
      belowTiers,
      limit: UPGRADES_PER_RUN,
    })
    let queued = 0
    for (const t of tracks) {
      if (!t.qualityTier) continue
      const res = await downloader.planUpgrade({ ...t, qualityTier: t.qualityTier as QualityTier })
      if (res.created) queued++
    }
    await markUpgradeChecked(
      deps.db,
      tracks.map((t) => t.path),
    )
    if (queued > 0) console.log(`[downloader] queued ${queued} quality upgrade(s)`)
    return queued
  }

  let followTimer: ReturnType<typeof setInterval> | null = null

  const enabledSources = async (): Promise<AcquireSource[]> => {
    const s = await settings()
    if (!s) return []
    const map = sourcesFor(s)
    const off = new Set(s.downloaderDisabledSources ?? [])
    return completeSourceOrder(s.downloaderSourceOrder)
      .filter((id) => !off.has(id))
      .map((id) => map.get(id as SourceId))
      .filter((src): src is AcquireSource => !!src)
  }
  const manual = createManualSearch({ sources: enabledSources })

  async function testSourcesNow(): Promise<Record<string, { success: boolean; message: string }>> {
    const s = await settings()
    if (!s) return {}
    const out: Record<string, { success: boolean; message: string }> = {}
    for (const [id, src] of sourcesFor(s)) {
      out[id] = await src.testConnection()
      recordCheck(id, out[id])
    }
    await notifyTransitions()
    return out
  }

  function recordCheck(id: SourceId, r: { success: boolean; message: string }) {
    if (r.success) sourceHealth.recordCheckPassed(id)
    else sourceHealth.recordFailure(id, r.message || 'Connection test failed', { checked: true })
  }

  /** Problems with the sources the downloader would actually use right now. */
  async function sourceAlerts(): Promise<SourceAlert[]> {
    const s = await settings()
    if (!s?.downloaderEnabled || !s.musicRootPath) return []
    const active = new Set((await enabledSources()).map((src) => src.id))
    const snap = sourceHealth.snapshot()
    const out: SourceAlert[] = []
    for (const id of active) {
      const h = snap[id]
      if (!h || !isSourceProblem(h)) continue
      out.push({
        source: id,
        name: SOURCE_NAMES[id],
        kind: h.needsAttention ? 'login' : 'unreachable',
        message: h.lastError ?? 'Not responding',
        since: h.since,
        retryAt: h.sidelinedUntil,
        lastCheckedAt: h.lastCheckedAt,
      })
    }
    return out
  }

  // Which sources were alerting at the last check, so a notification goes
  // out once per outage (down, then recovered) instead of every check.
  const alerting = new Map<SourceId, SourceAlert>()
  async function notifyTransitions() {
    const now = await sourceAlerts()
    const ids = new Set(now.map((a) => a.source))
    for (const a of now) {
      if (!alerting.has(a.source)) deps.onSourceAlert?.({ alert: a, status: 'down' })
      alerting.set(a.source, a)
    }
    for (const [id, a] of alerting) {
      if (ids.has(id)) continue
      alerting.delete(id)
      // Gone because it was switched off or unconfigured isn't a recovery.
      const active = (await enabledSources()).some((src) => src.id === id)
      if (active && sourceHealth.snapshot()[id]?.ok !== false) {
        deps.onSourceAlert?.({ alert: a, status: 'recovered' })
      }
    }
  }

  let checkTimer: ReturnType<typeof setInterval> | null = null
  let checking = false
  async function checkSources() {
    if (checking) return
    checking = true
    try {
      const s = await settings()
      if (!s?.downloaderEnabled || !s.musicRootPath) return
      for (const src of await enabledSources()) {
        recordCheck(
          src.id,
          await src.testConnection().catch((err) => ({ success: false, message: errMsg(err) })),
        )
      }
      await notifyTransitions()
    } catch (err) {
      console.warn('[downloader] source check failed:', errMsg(err))
    } finally {
      checking = false
    }
  }

  async function unavailableReason(): Promise<string | null> {
    const s = await settings()
    if (!s?.downloaderEnabled) {
      return 'The downloader is switched off. Turn it on under Settings → Downloader, then retry.'
    }
    if (!s.musicRootPath) {
      return 'No music folder is set. Choose the library folder under Settings → Downloader, then retry.'
    }
    return null
  }

  return {
    downloader,
    catalog,
    interactiveCatalog,
    /** The request target: album and artist requests go here while the downloader is on. */
    target,

    /** True while the downloader is switched on and has a music folder. */
    async isEnabled(): Promise<boolean> {
      return (await unavailableReason()) == null
    },

    /**
     * Why album and song requests cannot be queued, or null when they can.
     * A switched-on downloader with no music folder used to fail the request
     * with no error at all (the Requests row only said "Couldn't Start").
     */
    unavailableReason,

    /** Where Plex sees the music folder (for Settings); `fresh` re-detects now. */
    async plexFolder(fresh = false) {
      const s = await settings()
      if (!s) return { plexPath: null, sectionKeys: [], source: 'none' as const }
      return plexFolder(s, fresh)
    },

    /** Circuit-breaker state per source (sidelined, needs attention, last error). */
    sourceHealth: () => sourceHealth.snapshot(),

    /** Getters that are down or need a person, for the dashboard and profile badge. */
    sourceAlerts,

    /** Test every enabled getter now (also runs every 10 minutes). */
    checkSources,

    testSources: testSourcesNow,

    /** Manual search for a download, and queuing what the person picked. */
    manual,

    checkFollowedArtists,
    planUpgrades,

    /** Daily jobs (new releases from followed artists). Called once at boot. */
    startSchedules() {
      if (followTimer) return
      const run = async () => {
        await checkFollowedArtists().catch((err) =>
          console.warn('[downloader] followed-artist check failed:', errMsg(err)),
        )
        await planUpgrades().catch((err) =>
          console.warn('[downloader] upgrade planning failed:', errMsg(err)),
        )
      }
      setTimeout(run, 60_000)
      followTimer = setInterval(run, 6 * 60 * 60_000)
      setTimeout(() => void checkSources(), 30_000)
      checkTimer = setInterval(() => void checkSources(), SOURCE_CHECK_MS)
    },

    stop() {
      if (followTimer) clearInterval(followTimer)
      followTimer = null
      if (checkTimer) clearInterval(checkTimer)
      checkTimer = null
      pacing.stop()
      // A slot can be mid-download for minutes; don't hold shutdown for it --
      // interrupted rows are requeued on the next boot.
      return Promise.race([downloader.stop(), new Promise<void>((r) => setTimeout(r, 3_000))])
    },
  }
}

export type DownloaderService = ReturnType<typeof createDownloaderService>
