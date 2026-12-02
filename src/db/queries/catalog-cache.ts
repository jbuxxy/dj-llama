import { eq, lt, sql } from 'drizzle-orm'
import type { CatalogCacheStore } from '@/core/catalog/cache'
import type { Database } from '@/db'
import { catalogCache } from '@/db/schema'

/** Postgres side of the catalog answer cache (core/catalog/cache.ts). */
export function createCatalogCacheStore(db: Database): CatalogCacheStore {
  return {
    async get(key) {
      const [row] = await db
        .select({ body: catalogCache.body, expiresAt: catalogCache.expiresAt })
        .from(catalogCache)
        .where(eq(catalogCache.key, key))
        .limit(1)
      return row ?? null
    },
    async set(key, body, expiresAt) {
      await db
        .insert(catalogCache)
        .values({ key, body, expiresAt })
        .onConflictDoUpdate({
          target: catalogCache.key,
          set: { body: sql`excluded.body`, expiresAt: sql`excluded.expires_at` },
        })
    },
  }
}

/** Drop answers past their time. */
export async function pruneCatalogCache(db: Database): Promise<number> {
  const rows = await db
    .delete(catalogCache)
    .where(lt(catalogCache.expiresAt, new Date()))
    .returning({ key: catalogCache.key })
  return rows.length
}
