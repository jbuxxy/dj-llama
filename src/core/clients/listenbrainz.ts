import PQueue from 'p-queue'
import { isSyntheticArtistId } from '@/core/catalog/artist-id'
import { cachedCatalog } from '@/core/catalog/cache'
import { createHttpClient } from './http'

export type ListenBrainzRecording = {
  recordingMbid: string
  artistMbid: string
  artistName: string
  listenCount: number
}

type RadioResponse = Record<
  string,
  Array<{
    recording_mbid: string
    similar_artist_mbid: string
    similar_artist_name: string
    total_listen_count: number
  }>
>

/**
 * ListenBrainz's public artist-radio data: well-known recordings by artists
 * similar to a seed artist. Keyed by MusicBrainz artist ID; no account needed.
 */
export function createListenBrainzClient(baseUrl = 'https://api.listenbrainz.org') {
  const http = createHttpClient({ baseUrl, retries: 1, timeout: 15_000, publicIpOnly: true })
  // A shared public service -- keep it gentle.
  const queue = new PQueue({ concurrency: 2, interval: 1000, intervalCap: 2 })

  async function getSimilarArtistRecordings(
    artistMbid: string,
    maxArtists = 10,
  ): Promise<ListenBrainzRecording[]> {
    // DJ Llama's own artist ids mean nothing to ListenBrainz.
    if (isSyntheticArtistId(artistMbid)) return []
    const qs = new URLSearchParams({
      mode: 'easy',
      max_similar_artists: String(maxArtists),
      max_recordings_per_artist: '1',
      // Upper popularity band: recognisable tracks make better entry points
      // to an album than deep cuts.
      pop_begin: '70',
      pop_end: '100',
    })
    const res = (await queue.add(() =>
      http.get<RadioResponse>(`/1/lb-radio/artist/${artistMbid}?${qs.toString()}`),
    )) as RadioResponse
    return Object.values(res ?? {})
      .flat()
      .filter((r) => r.similar_artist_mbid !== artistMbid)
      .map((r) => ({
        recordingMbid: r.recording_mbid,
        artistMbid: r.similar_artist_mbid,
        artistName: r.similar_artist_name,
        listenCount: r.total_listen_count,
      }))
  }

  /** Artist + title for recordings ListenBrainz named only by id (its own metadata, not MusicBrainz). */
  async function getRecordingNames(
    recordingMbids: string[],
  ): Promise<Map<string, { artistName: string; title: string }>> {
    const out = new Map<string, { artistName: string; title: string }>()
    for (let i = 0; i < recordingMbids.length; i += 25) {
      const batch = recordingMbids.slice(i, i + 25)
      const path = `/1/metadata/recording/?recording_mbids=${batch.join(',')}&inc=artist`
      const res = await cachedCatalog(
        'listenbrainz',
        path,
        async () =>
          (await queue.add(() =>
            http.get<Record<string, { artist?: { name?: string }; recording?: { name?: string } }>>(
              path,
            ),
          )) as Record<string, { artist?: { name?: string }; recording?: { name?: string } }>,
      )
      for (const [mbid, meta] of Object.entries(res ?? {})) {
        const artistName = meta.artist?.name
        const title = meta.recording?.name
        if (artistName && title) out.set(mbid, { artistName, title })
      }
    }
    return out
  }

  /**
   * An artist's genres, most-voted first: ListenBrainz's own metadata
   * (only curated genres, not free tags). Real MusicBrainz ids only.
   */
  async function getArtistGenres(artistMbid: string, limit = 6): Promise<string[]> {
    if (isSyntheticArtistId(artistMbid)) return []
    type Tagged = Array<{
      tag?: { artist?: Array<{ tag: string; count: number; genre_mbid?: string }> }
    }>
    const path = `/1/metadata/artist/?artist_mbids=${artistMbid}&inc=tag`
    const res = await cachedCatalog(
      'listenbrainz',
      path,
      async () => (await queue.add(() => http.get<Tagged>(path))) as Tagged,
    )
    return (res?.[0]?.tag?.artist ?? [])
      .filter((t) => t.genre_mbid && t.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map((t) => t.tag)
  }

  return { getSimilarArtistRecordings, getRecordingNames, getArtistGenres }
}
