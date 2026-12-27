import type { Context } from 'hono'
import { Hono } from 'hono'
import * as z from 'zod'
import { DuplicatesError } from '@/core/library/duplicates-service'
import { logAndSanitize } from '@/core/validation'
import type { AppDependencies } from '@/server'
import { apiError } from '@/server/helpers/problem'
import { requireAdmin } from '@/server/helpers/require-user'
import { zJson, zParam, zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

// Library > Duplicates (admins only): it moves files and edits everyone's
// Plex playlists.

const listQuery = z.object({
  kind: z.enum(['leftovers', 'albums']).default('leftovers'),
  q: z.string().trim().max(200).optional(),
  folder: z.string().max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).default(0),
})
const setId = z.string().regex(/^[0-9a-f]{20}$/)
const decisions = z
  .array(
    z.object({
      setId,
      masterId: z.number().int().positive(),
      removeIds: z.array(z.number().int().positive()).min(1).max(50),
    }),
  )
  .min(1)
  .max(200)
  .refine((d) => new Set(d.map((x) => x.setId)).size === d.length, 'Each set only once')
const idParam = z.object({ id: z.coerce.number().int().positive() })

export function libraryDuplicatesRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  router.onError((err, c) =>
    err instanceof DuplicatesError
      ? apiError(c, 409, err.message)
      : apiError(c, 500, logAndSanitize(err, 'library-duplicates')),
  )
  const base = '/api/v1/library/duplicates'

  /** The service, or the refusal to send back. */
  async function open(c: Context<HonoEnv>) {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return { refused: auth.response }
    if (!deps.duplicates) return { refused: apiError(c, 503, 'Duplicates are not available') }
    return { service: deps.duplicates }
  }

  router.get(base, zQuery(listQuery), async (c) => {
    const o = await open(c)
    return o.refused ?? c.json(await o.service.list(c.req.valid('query')))
  })
  router.post(`${base}/preview`, zJson(z.object({ decisions })), async (c) => {
    const o = await open(c)
    return o.refused ?? c.json(await o.service.preview(c.req.valid('json').decisions))
  })
  router.post(
    `${base}/resolve`,
    zJson(z.object({ decisions, allowUnreadable: z.boolean().default(false) })),
    async (c) => {
      const o = await open(c)
      if (o.refused) return o.refused
      const body = c.req.valid('json')
      await o.service.resolve(body.decisions, body.allowUnreadable)
      return c.json(o.service.job(), 202)
    },
  )
  router.get(`${base}/cover/:id`, zParam(idParam), async (c) => {
    const o = await open(c)
    if (o.refused) return o.refused
    const cover = await o.service.cover(c.req.valid('param').id)
    // Ids aren't reused, but a file can be retagged.
    c.header('Cache-Control', `private, max-age=${cover ? 7 * 86_400 : 3_600}`)
    if (!cover) return apiError(c, 404, 'No cover in this file')
    return c.body(new Uint8Array(cover), 200, { 'Content-Type': 'image/jpeg' })
  })
  router.get(`${base}/job`, async (c) => {
    const o = await open(c)
    return o.refused ?? c.json(o.service.job())
  })

  router.get(`${base}/ignored`, async (c) => {
    const o = await open(c)
    return o.refused ?? c.json({ items: await o.service.ignored() })
  })
  router.post(`${base}/ignored`, zJson(z.object({ setId })), async (c) => {
    const o = await open(c)
    if (o.refused) return o.refused
    await o.service.ignore(c.req.valid('json').setId)
    return c.body(null, 204)
  })
  router.delete(`${base}/ignored/:id`, zParam(idParam), async (c) => {
    const o = await open(c)
    if (o.refused) return o.refused
    await o.service.unignore(c.req.valid('param').id)
    return c.body(null, 204)
  })

  router.get(`${base}/trash`, async (c) => {
    const o = await open(c)
    if (o.refused) return o.refused
    const rows = await o.service.trash()
    return c.json({
      items: rows.map((r) => ({
        id: r.id,
        title: String(r.track.title ?? ''),
        artistName: String(r.track.artistName ?? ''),
        albumTitle: (r.track.albumTitle as string | null) ?? null,
        qualityTier: (r.track.qualityTier as string | null) ?? null,
        sizeBytes: r.sizeBytes,
        trashedAt: r.trashedAt,
        purgeAt: r.purgeAt,
      })),
    })
  })
  router.post(`${base}/trash/:id/restore`, zParam(idParam), async (c) => {
    const o = await open(c)
    if (o.refused) return o.refused
    await o.service.restore(c.req.valid('param').id)
    return c.body(null, 204)
  })
  router.delete(`${base}/trash`, async (c) => {
    const o = await open(c)
    return o.refused ?? c.json({ deleted: await o.service.emptyTrash() })
  })
  return router
}
