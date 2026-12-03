import { Hono } from 'hono'
import * as z from 'zod'
import { logAndSanitize } from '@/core/validation'
import { librarySummary, listLibraryArtists, recentAdditions } from '@/db/queries/library-browse'
import type { AppDependencies } from '@/server'
import { notAuthenticated } from '@/server/helpers/auth-problems'
import { apiError } from '@/server/helpers/problem'
import { zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

// Library page: browse what's already owned. Read-only, any signed-in user
// (artists/albums are scoped to the global library plus their own Plex).

const artistsQuery = z.object({
  q: z.string().trim().max(200).optional(),
  letter: z
    .string()
    .regex(/^([A-Za-z]|#)$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
  offset: z.coerce.number().int().min(0).default(0),
})
const recentQuery = z.object({ limit: z.coerce.number().int().min(1).max(60).default(18) })

export function libraryBrowseRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  router.onError((err, c) => apiError(c, 500, logAndSanitize(err, 'library-browse')))

  router.get('/api/v1/library/browse/summary', async (c) => {
    const userId = c.get('userId')
    if (!userId) return notAuthenticated(c)
    return c.json(await librarySummary(deps.db, userId))
  })

  router.get('/api/v1/library/browse/artists', zQuery(artistsQuery), async (c) => {
    const userId = c.get('userId')
    if (!userId) return notAuthenticated(c)
    return c.json(await listLibraryArtists(deps.db, { userId, ...c.req.valid('query') }))
  })

  router.get('/api/v1/library/browse/recent', zQuery(recentQuery), async (c) => {
    const userId = c.get('userId')
    if (!userId) return notAuthenticated(c)
    const user = await deps.getUserById(userId)
    const isAdmin = !!user && (user.isAdmin || user.isOwner)
    return c.json(await recentAdditions(deps.db, { userId, isAdmin }, c.req.valid('query').limit))
  })

  return router
}
