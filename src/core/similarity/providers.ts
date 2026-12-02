import { type BridgeSong, bridge } from '@/core/acquire/sources/youtube'
import { artistCreditMatches } from '@/core/catalog/match'
import { createLastFmClient } from '@/core/clients/lastfm'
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
  id: 'listenbrainz' | 'lastfm' | 'youtube_music'
  name: string
  /** ListenBrainz works from the seed's artist MBID; the others from the track itself. */
  requiresArtistMbid: boolean
  getSimilarTracks(seed: SeedTrack): Promise<SimilarTrack[]>
}

const sameArtist = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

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

export function createLastFmProvider(
  client: Pick<ReturnType<typeof createLastFmClient>, 'getSimilarTracks'>,
): SimilarTrackProvider {
  return {
    id: 'lastfm',
    name: 'Last.fm',
    requiresArtistMbid: false,
    async getSimilarTracks(seed) {
      const similar = await client.getSimilarTracks(seed.artistName, seed.trackName)
      return (
        similar
          // Same-artist tracks mostly point back at albums already owned; the
          // gap-fill branch covers an owned artist's missing albums.
          .filter((t) => !sameArtist(t.artistName, seed.artistName))
          .map((t) => ({
            artistName: t.artistName,
            trackName: t.trackName,
            recordingMbid: t.mbid,
            similarityScore: t.match,
          }))
      )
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
        .filter((t) => t.artists.length > 0 && !sameArtist(t.artists[0] as string, seed.artistName))
        .map((t, i) => ({
          artistName: t.artists[0] as string,
          trackName: t.title,
          similarityScore: Math.max(0.4, 0.8 - i * 0.02),
        }))
    },
  }
}

/** ListenBrainz and YouTube Music always; Last.fm when an API key is configured. */
export function buildSimilarityProviders(lastfmApiKey: string | null | undefined) {
  const providers: SimilarTrackProvider[] = [
    createListenBrainzProvider(),
    createYoutubeMusicProvider(),
  ]
  if (lastfmApiKey) providers.push(createLastFmProvider(createLastFmClient(lastfmApiKey)))
  return providers
}
