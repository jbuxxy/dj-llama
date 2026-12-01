import { Hono } from 'hono'
import * as z from 'zod'
import { logAndSanitize } from '@/core/validation'
import {
  type DownloadStatus,
  getDownload,
  listDownloads,
  updateDownload,
} from '@/db/queries/downloads'
import type { AppDependencies } from '@/server'
import { apiError, notFoundProblem } from '@/server/helpers/problem'
import { adminGuard } from '@/server/middleware/admin-guard'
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

  router.post('/api/v1/downloads/:id/retry', guard, zParam(idParam), async (c) => {
    const { id } = c.req.valid('param')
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
    })
    return c.body(null, 204)
  })

  // Cancel = stop retrying. A download already mid-transfer finishes its
  // current attempt; it just won't be picked up again.
  router.post('/api/v1/downloads/:id/cancel', guard, zParam(idParam), async (c) => {
    const { id } = c.req.valid('param')
    const row = await getDownload(deps.db, id)
    if (!row)
      return notFoundProblem(
        c,
        'download-not-found',
        'Download not found',
        'errors.download.notFound',
      )
    await updateDownload(deps.db, id, {
      status: 'failed',
      error: 'Cancelled',
      nextAttemptAt: null,
    })
    return c.body(null, 204)
  })

  router.get('/api/v1/downloads/sources/health', guard, async (c) => {
    return c.json(deps.downloaderService?.sourceHealth() ?? {})
  })

  router.get('/api/v1/downloads/sources/test', guard, async (c) => {
    if (!deps.downloaderService) return c.json({})
    return c.json(await deps.downloaderService.testSources())
  })

  router.post('/api/v1/downloads/queue', guard, zJson(queueBody), async (c) => {
    if (!deps.downloaderService) return apiError(c, 503, 'Downloader not available')
    const body = c.req.valid('json')
    return c.json(await deps.downloaderService.downloader.planMissingSong(body))
  })

  return router
}
