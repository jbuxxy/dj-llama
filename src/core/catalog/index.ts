import { errMsg } from '@/core/validation'
import { matchingRecordings, searchQueries } from './match'
import { pickOriginalAlbum } from './original-album'
import type { CatalogAlbum, CatalogProvider, CatalogProviderId, CatalogTrack } from './types'

export type { CatalogAlbum, CatalogProvider, CatalogProviderId, CatalogTrack } from './types'

export type ResolvedRecording = {
  provider: CatalogProviderId
  /** The matched recording (title/artist/ISRC/duration as the provider lists it). */
  track: CatalogTrack
  isrc?: string
  /** The album the recording first appeared on, or null when only loose versions exist. */
  originalAlbum: CatalogAlbum | null
  /** Every release confirmed to carry this exact recording. */
  versions: CatalogTrack[]
}

// A hit with many remasters can carry a dozen ISRCs; the first few (search
// ranks the canonical ones first) are enough to find the original album.
const MAX_ISRCS_EXPANDED = 4

export type ProviderHealth = { ok: boolean; lastError?: string; lastErrorAt?: Date }

/**
 * Asks providers in order (Apple Music first, per the 2026-12-01 accuracy
 * comparison) and returns the first confident answer. A provider that
 * throws is recorded unhealthy and skipped for this lookup, so one broken
 * integration degrades coverage instead of failing every request.
 */
export function createCatalog(providers: CatalogProvider[]) {
  const health = new Map<CatalogProviderId, ProviderHealth>(
    providers.map((p) => [p.id, { ok: true }]),
  )

  function markFailed(id: CatalogProviderId, err: unknown) {
    health.set(id, { ok: false, lastError: errMsg(err), lastErrorAt: new Date() })
    // Apple's rate-limit cooldown is logged once where it starts.
    if ((err as Error)?.name !== 'AppleRateLimitedError') {
      console.warn(`[catalog] ${id} failed:`, errMsg(err))
    }
  }

  async function resolveWith(
    provider: CatalogProvider,
    wanted: { artistName: string; title: string; durationMs?: number },
  ): Promise<ResolvedRecording | null> {
    // Try query variants (censored / feat. / diacritics) until one matches.
    let matches: CatalogTrack[] = []
    for (const [artistQuery, titleQuery] of searchQueries(wanted.artistName, wanted.title)) {
      const results = await provider.searchTrack(artistQuery, titleQuery)
      matches = matchingRecordings(results, wanted)
      if (matches.length > 0) break
    }
    if (matches.length === 0) return null

    // Every release of every matching recording. A hit often exists as
    // several masters (original, remaster, single edit), each with its own
    // ISRC, and the original album can sit under any of them -- so expand
    // each distinct ISRC via the provider's ISRC lookup (Apple caps those, so
    // the search hits are kept too). Only results already confirmed to be the
    // requested song are ever considered: never other same-titled tracks,
    // which is how "AHH YEA" once mapped to the wrong album.
    const isrcs = [...new Set(matches.map((m) => m.isrc).filter((i): i is string => !!i))]
    const expanded: CatalogTrack[] = [...matches]
    if (provider.byIsrc) {
      for (const isrc of isrcs.slice(0, MAX_ISRCS_EXPANDED)) {
        const sameRecording = await provider.byIsrc(isrc)
        expanded.push(...matchingRecordings(sameRecording, { ...wanted, durationMs: undefined }))
      }
    }
    const seen = new Set<string>()
    const versions = expanded.filter((v) => {
      const key = `${v.id}:${v.album?.id ?? ''}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    const originalAlbum = pickOriginalAlbum(versions)
    // Report the recording that actually sits on the chosen album, so the
    // ISRC handed to downloaders is the one on that album's tracklist.
    const track =
      (originalAlbum && versions.find((v) => v.album?.id === originalAlbum.id)) ??
      matches[0] ??
      versions[0]
    if (!track) return null
    return { provider: provider.id, track, isrc: track.isrc, originalAlbum, versions }
  }

  async function firstAnswer<T>(
    call: (p: CatalogProvider) => Promise<T[]> | undefined,
  ): Promise<T[]> {
    for (const provider of providers) {
      try {
        const out = await call(provider)
        if (out && out.length > 0) return out
      } catch (err) {
        markFailed(provider.id, err)
      }
    }
    return []
  }

  return {
    providers: () => providers.map((p) => p.id),
    health: () => Object.fromEntries(health),

    async resolveRecording(wanted: {
      artistName: string
      title: string
      durationMs?: number
    }): Promise<ResolvedRecording | null> {
      for (const provider of providers) {
        try {
          const found = await resolveWith(provider, wanted)
          health.set(provider.id, { ok: true })
          if (found) return found
        } catch (err) {
          markFailed(provider.id, err)
        }
      }
      return null
    },

    /** Album lookups, first provider that answers (see request-album.ts). */
    async albumsByUpc(upcs: string[]): Promise<CatalogAlbum[]> {
      return firstAnswer((p) => p.albumsByUpc?.(upcs))
    },
    async searchAlbum(artistName: string, title: string): Promise<CatalogAlbum[]> {
      return firstAnswer((p) => p.searchAlbum?.(artistName, title))
    },
    /**
     * The first album `pick` accepts, asking each provider in turn: a
     * provider that answers with the wrong albums doesn't stop the search.
     */
    async findAlbum(
      artistName: string,
      title: string,
      pick: (albums: CatalogAlbum[]) => CatalogAlbum | null,
    ): Promise<CatalogAlbum | null> {
      for (const provider of providers) {
        if (!provider.searchAlbum) continue
        try {
          const hit = pick(await provider.searchAlbum(artistName, title))
          if (hit) return hit
        } catch (err) {
          markFailed(provider.id, err)
        }
      }
      return null
    },
    async artistAlbums(artistName: string): Promise<CatalogAlbum[]> {
      return firstAnswer((p) => p.artistAlbums?.(artistName))
    },

    /** Tracklist of an album from the provider that listed it. */
    async albumTracks(album: CatalogAlbum): Promise<CatalogTrack[]> {
      const provider = providers.find((p) => p.id === album.provider)
      if (!provider?.albumTracks) return []
      try {
        return await provider.albumTracks(album.id)
      } catch (err) {
        markFailed(provider.id, err)
        return []
      }
    },
  }
}

export type Catalog = ReturnType<typeof createCatalog>
