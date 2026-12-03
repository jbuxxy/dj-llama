import { createHttpClient } from '@/core/clients/http'
import { errMsg } from '@/core/validation'

// Moving from Lidarr: read what a Lidarr install was waiting for, once, and
// turn it into DJ Llama's own records -- its wanted (monitored, missing)
// albums become album requests with catalog ids, downloaded by the built-in
// downloader. Monitored artists are not followed: following is a separate,
// deliberate choice in DJ Llama. Nothing from Lidarr
// is kept afterwards: no URL, key, Lidarr id or MusicBrainz id is stored.

export type LidarrConnection = { url: string; apiKey: string }

export type WantedAlbum = { artistName: string; title: string; releaseDate?: string }

type RawAlbum = {
  title?: string
  releaseDate?: string
  artist?: { artistName?: string }
}

const PAGE_SIZE = 250
const MAX_PAGES = 200 // 50,000 albums: far past any real library

/** A read-only Lidarr client: just enough to list what it was waiting for. */
export function lidarrReader(conn: LidarrConnection) {
  const http = createHttpClient({
    baseUrl: `${conn.url.replace(/\/+$/, '')}/api/v1`,
    headers: { 'X-Api-Key': conn.apiKey },
    timeout: 60_000,
    retries: 1,
  })
  return {
    async check(): Promise<{ version?: string }> {
      return http.get<{ version?: string }>('/system/status')
    },
    async wantedAlbums(): Promise<WantedAlbum[]> {
      const out: WantedAlbum[] = []
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await http.get<{ records?: RawAlbum[]; totalRecords?: number }>(
          `/wanted/missing?page=${page}&pageSize=${PAGE_SIZE}&monitored=true&includeArtist=true&sortKey=releaseDate&sortDirection=descending`,
        )
        for (const r of res.records ?? []) {
          const artistName = r.artist?.artistName?.trim()
          const title = r.title?.trim()
          if (artistName && title) out.push({ artistName, title, releaseDate: r.releaseDate })
        }
        if ((res.records?.length ?? 0) < PAGE_SIZE) break
      }
      return out
    },
  }
}

export type LidarrImportDeps = {
  /** Which of these (artist, title) pairs are already in the library. */
  owned: (albums: WantedAlbum[]) => Promise<Set<number>>
  /** Which are already requested by someone and still open. */
  requested: (albums: WantedAlbum[]) => Promise<Set<number>>
  findAlbum: (
    artistName: string,
    title: string,
  ) => Promise<{ id: string; title: string; artistName: string; coverUrl?: string } | null>
  /** Ask for one album (an album request, sent to the downloader). */
  requestAlbum: (album: {
    artistName: string
    title: string
    catalogAlbumId: string
    coverUrl?: string
  }) => Promise<void>
  onProgress?: (message: string, current: number, total: number) => void
}

export type LidarrPreview = {
  wanted: number
  owned: number
  alreadyRequested: number
  toFetch: number
}

export type LidarrImportResult = LidarrPreview & {
  requested: number
  notFound: number
  notFoundExamples: string[]
}

/** What an import would do, without changing anything or searching the catalog. */
export async function previewLidarrImport(
  reader: ReturnType<typeof lidarrReader>,
  deps: Pick<LidarrImportDeps, 'owned' | 'requested'>,
): Promise<LidarrPreview & { albums: WantedAlbum[]; skip: Set<number> }> {
  const albums = await reader.wantedAlbums()
  const [owned, requested] = await Promise.all([deps.owned(albums), deps.requested(albums)])
  const skip = new Set([...owned, ...requested])
  return {
    wanted: albums.length,
    owned: owned.size,
    alreadyRequested: [...requested].filter((i) => !owned.has(i)).length,
    toFetch: albums.length - skip.size,
    albums,
    skip,
  }
}

/** Run the import: request every wanted album the catalog lists. */
export async function runLidarrImport(
  reader: ReturnType<typeof lidarrReader>,
  deps: LidarrImportDeps,
  opts: { limit?: number } = {},
): Promise<LidarrImportResult> {
  const { albums, skip, ...counts } = await previewLidarrImport(reader, deps)
  const todo = albums
    .filter((_, i) => !skip.has(i))
    .slice(0, opts.limit ?? Number.POSITIVE_INFINITY)
  const result: LidarrImportResult = {
    ...counts,
    requested: 0,
    notFound: 0,
    notFoundExamples: [],
  }

  let done = 0
  for (const want of todo) {
    done++
    deps.onProgress?.(`${want.artistName} — ${want.title}`, done, todo.length)
    try {
      const album = await deps.findAlbum(want.artistName, want.title)
      if (!album) {
        result.notFound++
        if (result.notFoundExamples.length < 20) {
          result.notFoundExamples.push(`${want.artistName} — ${want.title}`)
        }
        continue
      }
      await deps.requestAlbum({
        artistName: album.artistName,
        title: album.title,
        catalogAlbumId: album.id,
        coverUrl: album.coverUrl,
      })
      result.requested++
    } catch (err) {
      console.warn(`[lidarr-import] ${want.artistName} — ${want.title}: ${errMsg(err)}`)
      result.notFound++
    }
  }

  return result
}
