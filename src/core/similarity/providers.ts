import { type BridgeSong, bridge } from '@/core/acquire/sources/youtube'
import { artistCreditMatches } from '@/core/catalog/match'
import { createListenBrainzClient } from '@/core/clients/listenbrainz'

/** A track the listener likes or plays a lot, used to look up similar tracks. */
export type SeedTrack = { artistName: string; trackName: string; artistMbid?: string }

/** A similar track; its album is what ends up recommended. */
export type SimilarTrack = {
  artistName: string
  /** Empty when only the recording MBID is known (resolved via MusicBrainz). */
  trackName: string
  recordingMbid?: string
  similarityScore: number
}

export interface SimilarTrackProvider {
  id: 'listenbrainz' | 'youtube_music'
  name: string
  /** ListenBrainz works from the seed's artist MBID; the others from the track itself. */
  requiresArtistMbid: boolean
  getSimilarTracks(seed: SeedTrack): Promise<SimilarTrack[]>
}

export function createListenBrainzProvider(
  client: Pick<
    ReturnType<typeof createListenBrainzClient>,
    'getSimilarArtistRecordings'
  > = createListenBrainzClient(),
): SimilarTrackProvider {
  return {
    id: 'listenbrainz',
    name: 'ListenBrainz',
    requiresArtistMbid: true,
    async getSimilarTracks(seed) {
      if (!seed.artistMbid) return []
      const recordings = await client.getSimilarArtistRecordings(seed.artistMbid)
      // Radio data has no similarity score; rank order is the closest signal.
      return recordings.map((r, i) => ({
        artistName: r.artistName,
        trackName: '',
        recordingMbid: r.recordingMbid,
        similarityScore: Math.max(0.4, 0.8 - i * 0.04),
      }))
    },
  }
}

type RadioAnswer = { seed: BridgeSong | null; songs: BridgeSong[] }

/**
 * YouTube Music's song radio ("Up next" built from one song), through the
 * ytmusicapi bridge: no login, any song. Measured against real approve/reject
 * history it found the most approved artists of any single source and the
 * only ones no other source suggested.
 */
export function createYoutubeMusicProvider(
  radio: (query: string) => Promise<RadioAnswer> = (query) =>
    bridge<RadioAnswer>(['radio', query, '--limit', '25']),
): SimilarTrackProvider {
  return {
    id: 'youtube_music',
    name: 'YouTube Music',
    requiresArtistMbid: false,
    async getSimilarTracks(seed) {
      const { seed: found, songs } = await radio(`${seed.artistName} ${seed.trackName}`)
      // A radio built from some other song is no evidence about this one.
      if (!found || !artistCreditMatches(found.artists.join(', '), seed.artistName)) return []
      return songs
        .filter(
          (t) =>
            t.artists.length > 0 && !artistCreditMatches(t.artists.join(', '), seed.artistName),
        )
        .map((t, i) => ({
          artistName: t.artists[0] as string,
          trackName: t.title,
          similarityScore: Math.max(0.4, 0.8 - i * 0.02),
        }))
    },
  }
}

/** Both free and always on; no keys needed. */
export function buildSimilarityProviders(): SimilarTrackProvider[] {
  return [createListenBrainzProvider(), createYoutubeMusicProvider()]
}
