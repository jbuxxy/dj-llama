import { type Context, Hono } from 'hono'
import * as z from 'zod'
import { logAndSanitize } from '@/core/validation'
import {
  type ActivityBucket,
  activityCounts,
  cancelDownload,
  canUserSeeDownload,
  type DownloadStatus,
  deleteFollow,
  getDownload,
  listActivity,
  listDownloads,
  listFollows,
  setFollowMode,
  updateDownload,
} from '@/db/queries/downloads'
import type { AppDependencies } from '@/server'
import { notAuthenticated } from '@/server/helpers/auth-problems'
import { apiError, notFoundProblem } from '@/server/helpers/problem'
import { adminGuard, resolveAdmin } from '@/server/middleware/admin-guard'
import { zJson, zParam, zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

// Built-in downloader admin API: what's queued/downloading/imported, retry
// or cancel a row, test the configured sources, and queue a song by hand.

const STATUSES = [
  'queued',
  'searching',
  'downloading',
  'importing',
  'imported',
  'not_found',
  'failed',
] as const

const listQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((v) =>
      v ? v.split(',').filter((s) => (STATUSES as readonly string[]).includes(s)) : undefined,
    ),
  limit: z.coerce.number().int().min(1).max(500).optional(),
})
const idParam = z.object({ id: z.coerce.number().int().positive() })
const activityQuery = z.object({
  bucket: z.enum(['progress', 'attention', 'waiting', 'done']).default('progress'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
})
const manualSearchBody = z.object({
  artistName: z.string().trim().min(1).max(300),
  title: z.string().trim().min(1).max(500),
})
const pickBody = z.object({ resultId: z.string().uuid() })
const linkBody = z.object({ url: z.string().trim().url().max(1000) })
const queueBody = z.object({
  artistName: z.string().min(1).max(300),
  title: z.string().min(1).max(500),
  durationMs: z.number().int().positive().optional(),
})

export function downloadsRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  const guard = adminGuard(deps.getUserById)

  router.onError((err, c) => apiError(c, 500, logAndSanitize(err, 'downloads-route')))

  router.get('/api/v1/downloads', guard, zQuery(listQuery), async (c) => {
    const { status, limit } = c.req.valid('query')
    const rows = await listDownloads(deps.db, {
      statuses: status as DownloadStatus[] | undefined,
      limit,
    })
    return c.json(rows)
  })

  // Admins act on anything; everyone else on downloads for their own
  // playlists/requests.
  async function canAct(c: Context<HonoEnv>, id: number) {
    const userId = c.get('userId')
    if (!userId) return false
    if (await resolveAdmin(userId, deps.getUserById, c.get('legacyTokenAuth'))) return true
    return canUserSeeDownload(deps.db, id, userId)
  }

  router.get('/api/v1/requests/activity', zQuery(activityQuery), async (c) => {
    const userId = c.get('userId')
    if (!userId) return notAuthenticated(c)
    const isAdmin = await resolveAdmin(userId, deps.getUserById, c.get('legacyTokenAuth'))
    const { bucket, limit, offset } = c.req.valid('query')
    const scope = isAdmin ? null : userId
    const [items, counts] = await Promise.all([
      listActivity(deps.db, { bucket: bucket as ActivityBucket, userId: scope, limit, offset }),
      activityCounts(deps.db, scope),
    ])
    return c.json({
      items,
      counts,
      sourceHealth: isAdmin ? (deps.downloaderService?.sourceHealth() ?? {}) : {},
    })
  })

  router.post('/api/v1/downloads/:id/retry', zParam(idParam), async (c) => {
    const { id } = c.req.valid('param')
    if (!(await canAct(c, id))) return apiError(c, 403, 'Not allowed')
    const row = await getDownload(deps.db, id)
    if (!row)
      return notFoundProblem(
        c,
        'download-not-found',
        'Download not found',
        'errors.download.notFound',
      )
    await updateDownload(deps.db, id, {
      status: 'queued',
      attempts: 0,
      error: null,
      nextAttemptAt: null,
      progress: null,
      // A manual retry is a fresh start: previously rejected candidates get
      // another chance (e.g. after fixing a source).
      blocklist: null,
    })
    return c.body(null, 204)
  })

  // Cancel = stop retrying. A download already mid-transfer finishes its
  // current attempt; it just won't be picked up again.
  router.post('/api/v1/downloads/:id/cancel', zParam(idParam), async (c) => {
    const { id } = c.req.valid('param')
    if (!(await canAct(c, id))) return apiError(c, 403, 'Not allowed')
    const row = await getDownload(deps.db, id)
    if (!row)
      return notFoundProblem(
        c,
        'download-not-found',
        'Download not found',
        'errors.download.notFound',
      )
    await cancelDownload(deps.db, id)
    return c.body(null, 204)
  })

  // Manual search (admins): every source's plausible results for what the
  // admin typed; picking one (or pasting a link) queues exactly that.
  async function manualRow(c: Context<HonoEnv>, id: number) {
    const row = await getDownload(deps.db, id)
    if (!row) {
      return {
        error: notFoundProblem(
          c,
          'download-not-found',
          'Download not found',
          'errors.download.notFound',
        ),
      }
    }
    if (['searching', 'downloading', 'importing'].includes(row.status)) {
      return { error: apiError(c, 409, 'That download is running right now; try again shortly') }
    }
    return { row }
  }

  async function queuePick(id: number, row: { catalog: unknown }, pick: unknown) {
    await updateDownload(deps.db, id, {
      status: 'queued',
      attempts: 0,
      error: null,
      nextAttemptAt: null,
      progress: null,
      catalog: { ...((row.catalog as Record<string, unknown> | null) ?? {}), manualPick: pick },
    })
  }

  router.post(
    '/api/v1/downloads/:id/search',
    guard,
    zParam(idParam),
    zJson(manualSearchBody),
    async (c) => {
      if (!deps.downloaderService) return apiError(c, 503, 'Downloader not available')
      const { id } = c.req.valid('param')
      const found = await manualRow(c, id)
      if (found.error) return found.error
      const { artistName, title } = c.req.valid('json')
      const kind = found.row.kind as 'track' | 'album'
      return c.json(
        await deps.downloaderService.manual.search(id, {
          kind,
          artistName,
          title,
          wantedTrack: kind === 'track' ? found.row.title : undefined,
        }),
      )
    },
  )

  router.post('/api/v1/downloads/:id/pick', guard, zParam(idParam), zJson(pickBody), async (c) => {
    if (!deps.downloaderService) return apiError(c, 503, 'Downloader not available')
    const { id } = c.req.valid('param')
    const found = await manualRow(c, id)
    if (found.error) return found.error
    const pick = deps.downloaderService.manual.take(id, c.req.valid('json').resultId)
    if (!pick) return apiError(c, 410, 'Those results have expired; search again')
    await queuePick(id, found.row, pick)
    return c.body(null, 204)
  })

  router.post('/api/v1/downloads/:id/link', guard, zParam(idParam), zJson(linkBody), async (c) => {
    if (!deps.downloaderService) return apiError(c, 503, 'Downloader not available')
    const { id } = c.req.valid('param')
    const found = await manualRow(c, id)
    if (found.error) return found.error
    let pick: unknown
    try {
      const linked = await deps.downloaderService.manual.fromLink(
        c.req.valid('json').url,
        found.row.kind as 'track' | 'album',
      )
      // So the queue can say it's their link, not a search result they picked.
      pick = { ...linked, viaLink: true }
    } catch (err) {
      return apiError(c, 400, err instanceof Error ? err.message : 'Could not use that link')
    }
    await queuePick(id, found.row, pick)
    return c.body(null, 204)
  })

  // Followed artists, and what each one's new releases do (admin-only:
  // follows are server-wide): 'auto' downloads, 'ask' waits for an OK.
  router.get('/api/v1/follows', guard, async (c) => c.json({ follows: await listFollows(deps.db) }))

  router.patch(
    '/api/v1/follows/:id',
    guard,
    zParam(idParam),
    zJson(z.object({ newReleases: z.enum(['auto', 'ask']) })),
    async (c) => {
      const ok = await setFollowMode(
        deps.db,
        c.req.valid('param').id,
        c.req.valid('json').newReleases,
      )
      return ok ? c.body(null, 204) : apiError(c, 404, 'Not following that artist')
    },
  )

  router.delete('/api/v1/follows/:id', guard, zParam(idParam), async (c) => {
    const ok = await deleteFollow(deps.db, c.req.valid('param').id)
    return ok ? c.body(null, 204) : apiError(c, 404, 'Not following that artist')
  })

  router.get('/api/v1/downloads/sources/health', guard, async (c) => {
    return c.json(deps.downloaderService?.sourceHealth() ?? {})
  })

  // Getters that are down or need fixing -- the dashboard banner and the
  // badge on the profile button. Admin-only (guard): only they can fix it.
  router.get('/api/v1/downloads/sources/alerts', guard, async (c) => {
    return c.json({ alerts: (await deps.downloaderService?.sourceAlerts()) ?? [] })
  })

  // "Check again" on the banner: test every getter now instead of waiting.
  router.post('/api/v1/downloads/sources/check', guard, async (c) => {
    if (!deps.downloaderService) return c.json({ alerts: [] })
    await deps.downloaderService.checkSources()
    return c.json({ alerts: await deps.downloaderService.sourceAlerts() })
  })

  router.get('/api/v1/downloads/plex-folder', guard, async (c) => {
    if (!deps.downloaderService) return c.json({ plexPath: null, sectionKeys: [], source: 'none' })
    return c.json(await deps.downloaderService.plexFolder(c.req.query('fresh') === '1'))
  })

  router.get('/api/v1/downloads/sources/test', guard, async (c) => {
    if (!deps.downloaderService) return c.json({})
    return c.json(await deps.downloaderService.testSources())
  })

  router.post('/api/v1/downloads/queue', guard, zJson(queueBody), async (c) => {
    if (!deps.downloaderService) return apiError(c, 503, 'Downloader not available')
    const body = c.req.valid('json')
    return c.json(await deps.downloaderService.downloader.planMissingSong({ ...body, again: true }))
  })

  return router
}
