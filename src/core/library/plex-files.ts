import { createHttpClient, HttpError } from '@/core/clients/http'

// Every music file Plex has a record of, by path. Plex keeps the record of a
// file it can't find (in its trash) until someone empties the trash, but drops
// it at once when the song is deleted in Plex.

const PAGE = 2000

type PlexTrack = {
  deletedAt?: number
  Media?: Array<{ deletedAt?: number; Part?: Array<{ file?: string; deletedAt?: number }> }>
}

/** Null when Plex empties its trash by itself: then a missing record means nothing. */
export async function listPlexFiles(server: {
  url: string
  token: string
  sectionKeys: string[]
}): Promise<string[] | null> {
  const http = createHttpClient({
    baseUrl: server.url.replace(/\/+$/, ''),
    headers: { 'X-Plex-Token': server.token, Accept: 'application/json' },
    timeout: 60_000,
  })
  const get = <T>(path: string) =>
    http.get<T>(path).catch((err) => {
      if (err instanceof HttpError) throw new Error(`Plex answered ${err.status}`)
      throw err
    }) as Promise<T>

  const prefs = await get<{
    MediaContainer: { Setting?: Array<{ id: string; value: unknown }> }
  }>('/:/prefs')
  const auto = prefs.MediaContainer.Setting?.find((s) => s.id === 'autoEmptyTrash')?.value
  if (auto !== false && auto !== 0 && auto !== '0' && auto !== 'false') {
    console.log(
      '[plex-files] Plex empties its trash by itself, so deletions there are not followed',
    )
    return null
  }

  const files: string[] = []
  let tracks = 0
  let trashed = 0
  for (const section of server.sectionKeys) {
    for (let start = 0, total = 1; start < total; ) {
      const query = new URLSearchParams({
        type: '10',
        'X-Plex-Container-Start': String(start),
        'X-Plex-Container-Size': String(PAGE),
      })
      const { MediaContainer: page } = await get<{
        MediaContainer: { totalSize?: number; Metadata?: PlexTrack[] }
      }>(`/library/sections/${encodeURIComponent(section)}/all?${query}`)
      const list = page.Metadata ?? []
      if (page.totalSize == null) throw new Error('Plex did not say how many songs it has')
      total = page.totalSize
      // A short list would look like songs that were deleted.
      if (list.length === 0 && start < total) throw new Error('Plex stopped part way')
      start += list.length
      tracks += list.length
      for (const t of list) {
        const parts = (t.Media ?? []).flatMap((m) => m.Part ?? [])
        if (t.deletedAt || t.Media?.some((m) => m.deletedAt) || parts.some((p) => p.deletedAt)) {
          trashed++
        }
        for (const p of parts) if (p.file) files.push(p.file)
      }
    }
  }
  console.log(`[plex-files] Plex lists ${tracks} songs, ${trashed} of them in its trash`)
  return files
}
