import { randomUUID } from 'node:crypto'
import { errMsg } from '@/core/validation'
import type { AcquireSource, ManualQuery, SourceCandidate, SourceId } from './types'

// A person's own search for a download the automatic search couldn't
// finish: every enabled source is asked for anything plausible, and the
// person picks one (or pastes a link). The results stay on the server --
// a pick names one by id -- so what reaches yt-dlp, slskd or SABnzbd is
// always what a source returned, never something a browser sent.

const RESULTS_TTL_MS = 30 * 60_000
const MAX_SEARCHES = 50
const SOURCE_TIMEOUT_MS = 90_000

export type ManualResult = Pick<SourceCandidate, 'source' | 'tier' | 'label' | 'detail'> & {
  id: string
}

export type ManualSearchResponse = {
  results: ManualResult[]
  /** Sources that couldn't search, and why. */
  errors: Partial<Record<SourceId, string>>
}

type Stored = { downloadId: number; at: number; byId: Map<string, SourceCandidate> }

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} took too long`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

export function createManualSearch(deps: {
  sources: () => Promise<AcquireSource[]>
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  // Newest last; one entry per download (a new search replaces the old).
  const searches = new Map<number, Stored>()

  function remember(downloadId: number, candidates: SourceCandidate[]): ManualResult[] {
    for (const [id, s] of searches) {
      if (now() - s.at > RESULTS_TTL_MS) searches.delete(id)
    }
    searches.delete(downloadId)
    while (searches.size >= MAX_SEARCHES) {
      const oldest = searches.keys().next().value
      if (oldest === undefined) break
      searches.delete(oldest)
    }
    const byId = new Map<string, SourceCandidate>()
    const results = candidates.map((c) => {
      const id = randomUUID()
      byId.set(id, c)
      return { id, source: c.source, tier: c.tier, label: c.label, detail: c.detail }
    })
    searches.set(downloadId, { downloadId, at: now(), byId })
    return results
  }

  return {
    /** Asks every enabled source at once; slow or broken ones are reported, not fatal. */
    async search(downloadId: number, query: ManualQuery): Promise<ManualSearchResponse> {
      const sources = (await deps.sources()).filter((s) => s.browse)
      const errors: ManualSearchResponse['errors'] = {}
      const settled = await Promise.all(
        sources.map(async (s) => {
          try {
            return await withTimeout(
              (s.browse as NonNullable<AcquireSource['browse']>)(query),
              SOURCE_TIMEOUT_MS,
              s.id,
            )
          } catch (err) {
            errors[s.id] = errMsg(err)
            return []
          }
        }),
      )
      return { results: remember(downloadId, settled.flat()), errors }
    },

    /** The candidate a person picked from this download's latest search. */
    take(downloadId: number, resultId: string): SourceCandidate | null {
      const s = searches.get(downloadId)
      if (!s || now() - s.at > RESULTS_TTL_MS) return null
      return s.byId.get(resultId) ?? null
    },

    /** A pasted link, resolved by whichever source recognises it. */
    async fromLink(url: string, kind: 'track' | 'album'): Promise<SourceCandidate> {
      for (const s of await deps.sources()) {
        const c = await s.fromLink?.(url, kind)
        if (c) return c
      }
      throw new Error('Paste a YouTube, YouTube Music or Deezer link')
    },
  }
}

export type ManualSearch = ReturnType<typeof createManualSearch>
