import type { Context } from 'hono'
import { Hono } from 'hono'
import * as z from 'zod'
import { albumTitleKey } from '@/core/catalog/album-title'
import type { CatalogTrack } from '@/core/catalog/types'
import { findIncompleteAlbums } from '@/core/library/incomplete'
import { logAndSanitize } from '@/core/validation'
import {
  listActiveAlbumTitles,
  listFetchedAlbums,
  listLibrarySongs,
  requeueWholeAlbum,
} from '@/db/queries/incomplete-albums'
import { listUnmonitored } from '@/db/queries/unmonitored'
import type { AppDependencies } from '@/server'
import { apiError } from '@/server/helpers/problem'
import { requireAdmin } from '@/server/helpers/require-user'
import { zJson, zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

// Library > Incomplete (admins only): albums with songs missing, and a way
// to fetch them.

const listQuery = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).default(0),
})

export function libraryIncompleteRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  router.onError((err, c) => apiError(c, 500, logAndSanitize(err, 'library-incomplete')))
  const base = '/api/v1/library/incomplete'

  async function load(c: Context<HonoEnv>) {
    const auth = await requireAdmin(c, deps.getUserById)
    if (!auth.ok) return { refused: auth.response }
    const root = (await deps.getSettings())?.musicRootPath?.replace(/\/+$/, '')
    if (!root) {
      return { refused: apiError(c, 409, 'Set the music folder in Settings > Downloader first.') }
    }
    const [songs, removed, fetched] = await Promise.all([
      listLibrarySongs(deps.db, root),
      listUnmonitored(deps.db),
      listFetchedAlbums(deps.db),
    ])
    // A song deleted on purpose isn't one to get.
    const albums = findIncompleteAlbums(
      [...songs, ...removed.map((r) => ({ ...r, id: 0 }))],
      fetched,
    )
    return { userId: auth.userId, fetched, albums }
  }

  router.get(base, zQuery(listQuery), async (c) => {
    const l = await load(c)
    if (l.refused) return l.refused
    const { q, limit, offset } = c.req.valid('query')
    const active = new Set((await listActiveAlbumTitles(deps.db)).map(albumTitleKey))
    const words = q?.toLowerCase()
    const hits = l.albums.filter(
      (a) => !words || `${a.artistName} ${a.title}`.toLowerCase().includes(words),
    )
    return c.json({
      items: hits
        .slice(offset, offset + limit)
        .map((a) => ({ ...a, downloading: active.has(albumTitleKey(a.title)) })),
      total: hits.length,
    })
  })

  router.post(`${base}/fetch`, zJson(z.object({ key: z.string().max(4096) })), async (c) => {
    const l = await load(c)
    if (l.refused) return l.refused
    const album = l.albums.find((a) => a.key === c.req.valid('json').key)
    if (!album) return apiError(c, 404, 'This album is no longer incomplete.')
    const service = deps.downloaderService
    if (!service || !(await service.isEnabled())) {
      return apiError(c, 409, 'The downloader is off. Turn it on in Settings > Downloader.')
    }
    const ctx = { requestedByUserId: l.userId }
    const known = l.fetched.find((f) => album.key === `d:${f.downloadId}`)
    const res = known?.album
      ? await service.downloader.planCatalogAlbum(
          known.album,
          ctx,
          known.tracks as unknown as CatalogTrack[],
        )
      : await service.downloader.planAlbumByTitle({
          artistName: album.artistName,
          title: album.title,
          ...ctx,
        })
    // An earlier try that gave up would otherwise swallow this one.
    if (res.outcome === 'already-queued' && 'downloadId' in res && res.downloadId) {
      await requeueWholeAlbum(deps.db, res.downloadId)
    }
    return c.json({ outcome: res.outcome })
  })
  return router
}
