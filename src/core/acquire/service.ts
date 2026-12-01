import { dirname } from 'node:path'
import { createCatalog } from '@/core/catalog'
import { createAppleCatalogProvider } from '@/core/catalog/providers/apple'
import { createPlexClient } from '@/core/clients/plex'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import type { DownloadRow } from '@/db/queries/downloads'
import { getSettings } from '@/db/queries/settings'
import type { QualityRange, QualityTier } from './quality'
import { createSourceHealth } from './resilience'
import { createDeezerSource } from './sources/deezer'
import { createSlskdSource } from './sources/slskd'
import { createYoutubeSource } from './sources/youtube'
import type { AcquireSource, SourceId } from './types'
import { createDownloader } from './worker'

// Builds the built-in downloader from the live settings row: which sources
// are configured (in the admin's order), the quality slider, and paths. The
// worker re-reads these per job, so toggling it in Settings or pasting a new
// Deezer ARL takes effect without a restart.

type Settings = NonNullable<Awaited<ReturnType<typeof getSettings>>>

// Imports for one playlist arrive in bursts (a 12-track album lands as 12
// files); wait for Plex to index them, then re-sync the playlist once.
const PLAYLIST_RESYNC_DELAY_MS = 90_000

export function createDownloaderService(deps: {
  db: Database
  /** Re-run an imported playlist so newly downloaded songs get added to it. */
  resyncPlaylist: (playlistId: number) => Promise<void>
}) {
  const catalog = createCatalog([createAppleCatalogProvider()])
  const sourceHealth = createSourceHealth()

  // Source instances hold sessions (Deezer login); rebuild only when their
  // config changes.
  let cache: { key: string; sources: Map<SourceId, AcquireSource> } | null = null

  function sourcesFor(s: Settings): Map<SourceId, AcquireSource> {
    const key = JSON.stringify([s.deezerArl, s.slskdUrl, s.slskdApiKey, s.slskdDownloadsPath])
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
    map.set('youtube', createYoutubeSource())
    cache = { key, sources: map }
    return map
  }

  async function settings(): Promise<Settings | null> {
    return (await getSettings(deps.db)) ?? null
  }

  const pendingResync = new Map<number, ReturnType<typeof setTimeout>>()
  function scheduleResync(playlistId: number) {
    const existing = pendingResync.get(playlistId)
    if (existing) clearTimeout(existing)
    pendingResync.set(
      playlistId,
      setTimeout(() => {
        pendingResync.delete(playlistId)
        deps
          .resyncPlaylist(playlistId)
          .catch((err) =>
            console.error(`[downloader] playlist ${playlistId} resync failed:`, errMsg(err)),
          )
      }, PLAYLIST_RESYNC_DELAY_MS),
    )
  }

  async function scanInPlex(s: Settings, files: string[]) {
    if (!s.plexAdminUrl || !s.plexAdminToken || !s.musicRootPath || !s.plexMusicRootPath) return
    const sections = s.plexMusicSectionIds?.length ? s.plexMusicSectionIds : []
    if (sections.length === 0) return
    const plex = createPlexClient(s.plexAdminUrl, s.plexAdminToken)
    const folders = new Set(
      files.map((f) =>
        dirname(f).replace(s.musicRootPath as string, s.plexMusicRootPath as string),
      ),
    )
    for (const folder of folders) {
      for (const section of sections) {
        await plex
          .refreshSectionPath(section, folder)
          .catch((err) => console.warn(`[downloader] Plex scan of ${folder} failed:`, errMsg(err)))
      }
    }
  }

  const downloader = createDownloader({
    db: deps.db,
    catalog,
    sourceHealth,
    concurrency: 2,
    async sources() {
      const s = await settings()
      if (!s) return []
      const map = sourcesFor(s)
      const off = new Set(s.downloaderDisabledSources ?? [])
      return (s.downloaderSourceOrder ?? ['deezer', 'soulseek', 'youtube'])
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
      if (row.playlistId) scheduleResync(row.playlistId)
    },
  })

  return {
    downloader,
    catalog,

    /** True when missing songs should go to the built-in downloader instead of Lidarr. */
    async isEnabled(): Promise<boolean> {
      const s = await settings()
      return Boolean(s?.downloaderEnabled && s.musicRootPath)
    },

    /** Circuit-breaker state per source (sidelined, needs attention, last error). */
    sourceHealth: () => sourceHealth.snapshot(),

    async testSources(): Promise<Record<string, { success: boolean; message: string }>> {
      const s = await settings()
      if (!s) return {}
      const out: Record<string, { success: boolean; message: string }> = {}
      for (const [id, src] of sourcesFor(s)) out[id] = await src.testConnection()
      return out
    },

    stop() {
      for (const t of pendingResync.values()) clearTimeout(t)
      pendingResync.clear()
      // A slot can be mid-download for minutes; don't hold shutdown for it --
      // interrupted rows are requeued on the next boot.
      return Promise.race([downloader.stop(), new Promise<void>((r) => setTimeout(r, 3_000))])
    },
  }
}

export type DownloaderService = ReturnType<typeof createDownloaderService>
