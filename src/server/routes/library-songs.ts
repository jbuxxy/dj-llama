import type { Context } from 'hono'
import { Hono } from 'hono'
import * as z from 'zod'
import { DuplicatesError } from '@/core/library/duplicates-service'
import { logAndSanitize } from '@/core/validation'
import {
  listMissing,
  listSongsBy,
  listTracksByIds,
  listUnmonitored,
  listUnmonitoredByIds,
} from '@/db/queries/unmonitored'
import type { AppDependencies } from '@/server'
import { apiError } from '@/server/helpers/problem'
import { requireAdmin } from '@/server/helpers/require-user'
import { zJson, zQuery } from '@/server/schemas/validator'
import type { HonoEnv } from '@/server/types'

// The library's own files (admins only): delete songs, and what to do about
// missing and deleted ones.

const songsQuery = z.object({
  artist: z.string().trim().min(1).max(500),
  album: z.string().trim().max(500).optional(),
})
const idsBody = z.object({ ids: z.array(z.number().int().positive()).min(1).max(1000) })

type Song = {
  id: number
  title: string
  artistName: string
  albumArtist: string | null
  albumTitle: string | null
  trackNumber: number | null
  discNumber: number | null
  durationMs: number | null
}
const view = (r: Song) => ({
  id: r.id,
  title: r.title,
  artistName: r.artistName,
  albumArtist: r.albumArtist ?? r.artistName,
  albumTitle: r.albumTitle,
  trackNumber: r.trackNumber,
  discNumber: r.discNumber,
  durationMs: r.durationMs,
})

export function librarySongsRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()
  router.onError((err, c) =>
    err instanceof DuplicatesError
      ? apiError(c, 409, err.message)
      : apiError(c, 500, logAndSanitize(err, 'library-songs')),
  )
  const base = '/api/v1/library'
  const refuse = async (c: Context<HonoEnv>) => {
    const auth = await requireAdmin(c, deps.getUserById)
    return auth.ok ? null : auth.response
  }

  router.get(`${base}/songs`, zQuery(songsQuery), async (c) => {
    const no = await refuse(c)
    if (no) return no
    const { artist, album } = c.req.valid('query')
    const rows = await listSongsBy(deps.db, artist, album)
    return c.json({
      items: rows.map((r) => ({
        ...view(r),
        qualityTier: r.qualityTier,
        missing: r.missingSince != null,
      })),
    })
  })
  router.post(`${base}/songs/delete`, zJson(idsBody), async (c) => {
    const no = await refuse(c)
    if (no) return no
    if (!deps.duplicates) return apiError(c, 503, 'Deleting is not available')
    return c.json(await deps.duplicates.remove(c.req.valid('json').ids))
  })

  router.get(`${base}/missing`, async (c) => {
    const no = await refuse(c)
    if (no) return no
    const rows = await listMissing(deps.db)
    return c.json({ items: rows.map((r) => ({ ...view(r), since: r.missingSince })) })
  })
  router.get(`${base}/unmonitored`, async (c) => {
    const no = await refuse(c)
    if (no) return no
    const rows = await listUnmonitored(deps.db)
    return c.json({ items: rows.map((r) => ({ ...view(r), since: r.removedAt })) })
  })

  /** Download songs again: missing ones by library id, deleted ones by their id on that list. */
  for (const list of ['missing', 'unmonitored'] as const) {
    router.post(`${base}/${list}/download`, zJson(idsBody), async (c) => {
      const no = await refuse(c)
      if (no) return no
      const service = deps.downloaderService
      if (!service || !(await service.isEnabled())) {
        return apiError(c, 409, 'The downloader is off. Turn it on in Settings > Downloader.')
      }
      const { ids } = c.req.valid('json')
      const songs =
        list === 'missing'
          ? (await listTracksByIds(deps.db, ids)).filter((r) => r.missingSince)
          : await listUnmonitoredByIds(deps.db, ids)
      let queued = 0
      for (const song of songs) {
        if ((await service.downloader.planSongAgain(song)).outcome !== 'owned') queued++
      }
      return c.json({ queued })
    })
  }
  return router
}
