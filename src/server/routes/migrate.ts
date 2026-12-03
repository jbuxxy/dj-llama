import { and, inArray, isNull } from 'drizzle-orm'
import { Hono } from 'hono'
import * as z from 'zod'
import { findAlbum } from '@/core/catalog/browse'
import { activityTracker } from '@/core/jobs/activity'
import { normalizeAlbumTitle, normalizeArtistName } from '@/core/library/normalize'
import {
  type LidarrImportDeps,
  type LidarrImportResult,
  lidarrReader,
  previewLidarrImport,
  runLidarrImport,
  type WantedAlbum,
} from '@/core/migrate/lidarr-import'
import { errMsg } from '@/core/validation'
import { followArtist } from '@/db/queries/downloads'
import { findOwnedAlbumsByName } from '@/db/queries/library-ownership'
import { getUserById } from '@/db/queries/users'
import { requests } from '@/db/schema'
import type { AppDependencies } from '@/server'
import { apiError } from '@/server/helpers/problem'
import { requireAdmin } from '@/server/helpers/require-user'
import { zJson } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'
import { submitRequest } from './requests'

// Moving from Lidarr (setup wizard, Settings > Downloader): preview what a
// Lidarr install was waiting for, then import it once. The URL and key are
// used for that request only and never stored.

const connectionSchema = z.object({
  url: z.string().trim().url().max(500),
  apiKey: z.string().trim().min(1).max(200),
  /** Import at most this many albums and artists (a trial run). */
  limit: z.number().int().min(1).max(100_000).optional(),
})

const key = (artistName: string, title: string) =>
  `${normalizeArtistName(artistName)}::${normalizeAlbumTitle(title)}`

export function migrateRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  let running = false
  let last: { result?: LidarrImportResult; error?: string; finishedAt?: string } = {}

  async function owned(albums: WantedAlbum[]): Promise<Set<number>> {
    const hit = await findOwnedAlbumsByName(
      deps.db,
      albums.map((a, i) => ({ id: String(i), artistName: a.artistName, title: a.title })),
    )
    return new Set([...hit].map(Number))
  }

  async function requested(albums: WantedAlbum[]): Promise<Set<number>> {
    const open = await deps.db
      .select({ artistName: requests.artistName, title: requests.albumTitle })
      .from(requests)
      .where(
        and(
          inArray(requests.kind, ['album']),
          inArray(requests.status, ['pending', 'dispatched']),
          isNull(requests.dismissedAt),
        ),
      )
    const keys = new Set(open.filter((r) => r.title).map((r) => key(r.artistName, r.title ?? '')))
    return new Set(albums.flatMap((a, i) => (keys.has(key(a.artistName, a.title)) ? [i] : [])))
  }

  router.post('/api/v1/migrate/lidarr/preview', zJson(connectionSchema), async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    const reader = lidarrReader(c.req.valid('json'))
    try {
      await reader.check()
    } catch (err) {
      return apiError(c, 502, `Couldn't reach Lidarr: ${errMsg(err)}`)
    }
    try {
      const {
        albums: _a,
        artists: _r,
        skip: _s,
        ...preview
      } = await previewLidarrImport(reader, {
        owned,
        requested,
      })
      return c.json(preview)
    } catch (err) {
      return apiError(c, 502, `Couldn't read Lidarr's wanted list: ${errMsg(err)}`)
    }
  })

  router.post('/api/v1/migrate/lidarr/import', zJson(connectionSchema), async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    if (running) return apiError(c, 409, 'An import is already running')
    const admin = await getUserById(deps.db, auth.userId)
    if (!admin) return apiError(c, 403, 'Admin account not found')
    const { limit, ...conn } = c.req.valid('json')
    const reader = lidarrReader(conn)
    try {
      await reader.check()
    } catch (err) {
      return apiError(c, 502, `Couldn't reach Lidarr: ${errMsg(err)}`)
    }

    running = true
    last = {}
    const activity = activityTracker.start(auth.userId, {
      kind: 'bulk_action',
      label: 'Importing from Lidarr',
      message: "Reading Lidarr's wanted list...",
    })
    const importDeps: LidarrImportDeps = {
      owned,
      requested,
      findAlbum: (artistName, title) => findAlbum(artistName, title),
      requestAlbum: async (album) => {
        await submitRequest(deps, admin, {
          kind: 'album',
          artistMbid: '',
          artistName: album.artistName,
          albumTitle: album.title,
          catalogAlbumId: album.catalogAlbumId,
          coverUrl: album.coverUrl,
        })
      },
      follow: (artist) =>
        followArtist(deps.db, { name: artist.name }, auth.userId, { autoDownload: false }),
      onProgress: (message, current, total) => activity.update({ message, current, total }),
    }
    void runLidarrImport(reader, importDeps, { limit })
      .then((result) => {
        last = { result, finishedAt: new Date().toISOString() }
        activity.done({
          resultSummary: `${result.requested} albums requested, ${result.followed} artists followed, ${result.notFound} not found`,
        })
        console.log(
          `[lidarr-import] ${result.requested} requested, ${result.notFound} not found, ${result.followed} followed`,
        )
      })
      .catch((err) => {
        last = { error: errMsg(err), finishedAt: new Date().toISOString() }
        activity.fail(`Import failed: ${errMsg(err)}`)
      })
      .finally(() => {
        running = false
      })
    return c.json({ started: true }, 202)
  })

  router.get('/api/v1/migrate/lidarr/status', async (c) => {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return auth.response
    return c.json({ running, ...last })
  })

  return router
}
