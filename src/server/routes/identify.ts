import { Hono } from 'hono'
import { recognizeSong } from '@/core/clients/shazam'
import type { AppDependencies } from '@/server'
import { apiError } from '@/server/helpers/problem'
import { requireUser } from '@/server/helpers/require-user'
import { findOwnedAlbumsByName } from '@/server/routes/requests'
import type { HonoEnv } from '@/server/types'

const MAX_AUDIO_BYTES = 15 * 1024 * 1024

type IdentifyResponse =
  | { matched: false }
  | { matched: true; resolved: false; artist: string; title: string }
  | {
      matched: true
      resolved: true
      artist: string
      title: string
      artistName: string
      /** Catalog id of the album the song first appeared on ("apple:123"). */
      albumId: string
      albumTitle: string
      releaseDate?: string
      coverUrl?: string
      alreadyOwned: boolean
    }

export function identifyRoutes(deps: AppDependencies) {
  const router = new Hono<HonoEnv>()

  // Upload a short audio clip, identify the song via Shazam, then find the
  // album it first appeared on. Deliberately side-effect-free: creating the
  // actual request is a separate call into the existing POST /api/v1/requests
  // (see requests.ts), so all dispatch/auto-approve/already-owned logic stays
  // in exactly one place.
  router.post('/api/v1/identify', async (c) => {
    const auth = requireUser(c)
    if (!auth.ok) return auth.response

    const contentType = c.req.header('content-type') ?? ''
    if (!contentType.includes('multipart/form-data')) {
      return apiError(c, 400, 'Expected multipart/form-data upload')
    }

    const form = await c.req.formData().catch(() => null)
    const file = form?.get('file')
    if (!file || !(file instanceof File)) {
      return apiError(c, 400, 'No audio file provided')
    }
    if (file.size === 0 || file.size > MAX_AUDIO_BYTES) {
      return apiError(c, 400, 'Audio clip is empty or too large')
    }

    const bytes = new Uint8Array(await file.arrayBuffer())
    const identified = await recognizeSong(bytes).catch((err: unknown) => {
      console.warn('[identify] Shazam lookup failed:', err instanceof Error ? err.message : err)
      return null
    })

    if (!identified) {
      return c.json({ matched: false } satisfies IdentifyResponse)
    }

    // The album the song first appeared on, from Apple Music (by ISRC when
    // Shazam has one) -- the same choice the downloader makes.
    const resolved = await deps.downloaderService?.interactiveCatalog
      .resolveRecording({ artistName: identified.artist, title: identified.title })
      .catch(() => null)
    const album = resolved?.originalAlbum
    if (!album) {
      return c.json({
        matched: true,
        resolved: false,
        artist: identified.artist,
        title: identified.title,
      } satisfies IdentifyResponse)
    }
    const albumId = `${album.provider}:${album.id}`
    const owned = await findOwnedAlbumsByName(deps.db, [
      { id: albumId, artistName: album.artistName, title: album.title },
    ])
    return c.json({
      matched: true,
      resolved: true,
      artist: identified.artist,
      title: identified.title,
      artistName: album.artistName,
      albumId,
      albumTitle: album.title,
      releaseDate: album.releaseDate,
      coverUrl: album.coverUrl,
      alreadyOwned: owned.has(albumId),
    } satisfies IdentifyResponse)
  })

  return router
}
