// Catalog answers (Apple Music, Deezer, YouTube Music) don't change from one
// minute to the next, and asking again only spends rate limit -- Apple's is
// strict and unpublished. Every catalog GET goes through here: memory
// first, then Postgres (survives restarts, shared by scans and Search),
// then the service. Errors are never cached; empty answers only briefly.

export type CatalogCacheStore = {
  get: (key: string) => Promise<{ body: unknown; expiresAt: Date } | null>
  set: (key: string, body: unknown, expiresAt: Date) => Promise<void>
}

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
/** Empty answers (nothing found) are re-asked sooner: catalogs add releases. */
const EMPTY_TTL_MS = 6 * HOUR
const MEMORY_MAX = 5000

let store: CatalogCacheStore | null = null
const memory = new Map<string, { body: unknown; exp: number }>()
const inflight = new Map<string, Promise<unknown>>()

/** Wire the Postgres store (index.ts). Without one, only memory is used. */
export function setCatalogCacheStore(s: CatalogCacheStore | null): void {
  store = s
}

/** Test helper. */
export function clearCatalogCache(): void {
  memory.clear()
  inflight.clear()
}

/**
 * How long an answer stays good, by what was asked. null = never cache
 * (playlists: imports and syncs must see the playlist as it is now).
 */
export function ttlFor(
  source: 'apple' | 'deezer' | 'youtube' | 'listenbrainz',
  path: string,
): number | null {
  if (/playlist/i.test(path)) return null
  // ListenBrainz metadata (artist genres, recording names) barely changes.
  if (source === 'listenbrainz') return /^\/1\/metadata\//.test(path) ? 7 * DAY : null
  if (source === 'apple') {
    if (/\/artists\/[^/?]+\/albums/.test(path)) return 12 * HOUR // new releases
    if (/\/search\?/.test(path)) return DAY
    return 7 * DAY // albums, tracklists, artists, ISRC/UPC lookups
  }
  if (source === 'deezer') {
    if (/^\/artist\/\d+\/albums/.test(path)) return 12 * HOUR
    if (/^\/search\//.test(path)) return DAY
    return 7 * DAY
  }
  // youtube bridge args joined by spaces: "search ...", "album <id>"
  if (path.startsWith('album ')) return 7 * DAY
  if (path.startsWith('search ') || path.startsWith('radio ')) return DAY
  return null
}

const isEmpty = (body: unknown): boolean => {
  if (body == null) return true
  if (Array.isArray(body)) return body.length === 0
  if (typeof body !== 'object') return false
  const o = body as Record<string, unknown>
  // Apple { data: [] } / { results: {} }, Deezer { data: [] }, bridge { songs|albums: [] }
  for (const k of ['data', 'songs', 'albums'])
    if (Array.isArray(o[k])) return (o[k] as unknown[]).length === 0
  if (o.results && typeof o.results === 'object') return Object.keys(o.results).length === 0
  return false
}

function remember(key: string, body: unknown, exp: number): void {
  if (memory.size >= MEMORY_MAX) {
    const oldest = memory.keys().next().value
    if (oldest !== undefined) memory.delete(oldest)
  }
  memory.set(key, { body, exp })
}

export async function cachedCatalog<T>(
  source: 'apple' | 'deezer' | 'youtube' | 'listenbrainz',
  path: string,
  load: () => Promise<T>,
): Promise<T> {
  const ttl = ttlFor(source, path)
  if (ttl == null) return load()
  const key = `${source}:${path}`
  const now = Date.now()

  const hit = memory.get(key)
  if (hit && hit.exp > now) return hit.body as T

  const pending = inflight.get(key)
  if (pending) return pending as Promise<T>

  const run = (async () => {
    const stored = await store?.get(key).catch(() => null)
    if (stored && stored.expiresAt.getTime() > now) {
      remember(key, stored.body, stored.expiresAt.getTime())
      return stored.body as T
    }
    const body = await load()
    const exp = Date.now() + (isEmpty(body) ? Math.min(ttl, EMPTY_TTL_MS) : ttl)
    remember(key, body, exp)
    void store?.set(key, body, new Date(exp)).catch(() => {})
    return body
  })()
  inflight.set(key, run)
  try {
    return await run
  } finally {
    inflight.delete(key)
  }
}
