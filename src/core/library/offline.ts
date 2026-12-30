import { readdir } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { errMsg } from '@/core/validation'
import type { Database } from '@/db'
import { libraryTracks } from '@/db/schema'

// When part of the music is out of reach. The folder can be a pool of drives:
// one dropping out gives no error, its songs just aren't listed.

const MASS_LOSS_MIN = 100
const MASS_LOSS_SHARE = 0.1

/** Losing this much at once is a drive offline, never songs someone deleted. */
export const isMassLoss = (gone: number, known: number) =>
  gone > MASS_LOSS_MIN && gone > known * MASS_LOSS_SHARE

export type LibraryTrouble = {
  /** 'folder': nothing can be read or written. 'drive': a large part is missing. */
  kind: 'folder' | 'drive'
  reason: string
}

const CACHE_MS = 30_000

/** Why automatic downloads should wait, or null when the music folder is fine. */
export function createLibraryWatch(deps: {
  db: Database
  musicRoot: () => Promise<string | null>
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  let cache: { at: number; value: LibraryTrouble | null } | null = null

  async function check(): Promise<LibraryTrouble | null> {
    const root = (await deps.musicRoot())?.replace(/\/+$/, '')
    if (!root) return null
    const [row] = await deps.db
      .select({
        known: sql<number>`count(*)::int`,
        missing: sql<number>`count(${libraryTracks.missingSince})::int`,
      })
      .from(libraryTracks)
      .where(sql`${libraryTracks.path} LIKE ${`${root}/%`}`)
    const { known, missing } = row ?? { known: 0, missing: 0 }
    try {
      const names = await readdir(root)
      if (known > 0 && !names.some((n) => !n.startsWith('.'))) {
        return { kind: 'folder', reason: 'The music folder looks empty' }
      }
    } catch (err) {
      return { kind: 'folder', reason: `The music folder can't be read (${errMsg(err)})` }
    }
    return isMassLoss(missing, known)
      ? { kind: 'drive', reason: `${missing} of ${known} songs are missing. Is a drive offline?` }
      : null
  }

  return async function trouble(): Promise<LibraryTrouble | null> {
    if (!cache || now() - cache.at > CACHE_MS) cache = { at: now(), value: await check() }
    return cache.value
  }
}
