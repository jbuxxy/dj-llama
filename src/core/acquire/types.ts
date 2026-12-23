import type { QualityTier } from './quality'

export type SourceId = 'deezer' | 'soulseek' | 'youtube' | 'usenet' | 'torrent'

/** What a download is trying to get: one song, or a whole album (which must contain `wantedTrackTitle`). */
export type Wanted = {
  kind: 'track' | 'album'
  artistName: string
  /** Track title (kind 'track') or album title (kind 'album'). */
  title: string
  albumTitle?: string
  wantedTrackTitle?: string
  isrc?: string
  upc?: string
  durationMs?: number
  /** Release year (YYYY), when the catalog knows it. */
  year?: string
  /** An album no catalog lists: confirmed by its folder or release name alone. */
  uncatalogued?: boolean
  /** For albums: the expected tracklist from the catalog (titles, numbers, ISRCs, durations). */
  tracks?: Array<{
    title: string
    trackNumber?: number
    discNumber?: number
    isrc?: string
    durationMs?: number
  }>
}

export type SourceCandidate = {
  source: SourceId
  tier: QualityTier
  /** Human-readable description for logs/UI ("Deezer MP3 128", "slsk user123: FLAC folder"). */
  label: string
  /** Source-specific data needed to download it (ids, usernames, file paths). JSON-serializable. */
  ref: Record<string, unknown>
  /** What it is, for a person choosing between results (manual search). */
  detail?: {
    artistName?: string
    title?: string
    albumTitle?: string
    durationMs?: number
    sizeBytes?: number
    fileCount?: number
  }
}

/** A person's own search: artist and title as they typed them. */
export type ManualQuery = {
  kind: 'track' | 'album'
  artistName: string
  title: string
  /** For a song: its own title, when the search names its album instead (Usenet). */
  wantedTrack?: string
}

export type DownloadedFile = {
  path: string
  /** What the source says this file is, for tagging/verification. */
  hint?: {
    title?: string
    artistName?: string
    albumTitle?: string
    albumArtist?: string
    trackNumber?: number
    discNumber?: number
    isrc?: string
    durationMs?: number
    coverUrl?: string
    releaseDate?: string
  }
}

export interface AcquireSource {
  id: SourceId
  /** Quality tiers this source can deliver with the current account/config. */
  deliverable(): Promise<QualityTier[]>
  /** Candidates for `wanted`, already verified to be the right song/album. */
  search(wanted: Wanted): Promise<SourceCandidate[]>
  /** Downloads a candidate into `destDir` (a per-download scratch folder). */
  download(
    candidate: SourceCandidate,
    destDir: string,
    onProgress?: (percent: number) => void,
  ): Promise<DownloadedFile[]>
  testConnection(): Promise<{ success: boolean; message: string }>
  /**
   * Manual search: everything plausible for what a person typed, best
   * first, without the automatic search's checks -- the person decides.
   */
  browse?(query: ManualQuery): Promise<SourceCandidate[]>
  /** A pasted link to this source (a YouTube video, a Deezer track), or null when it isn't one. */
  fromLink?(url: string, kind: 'track' | 'album'): Promise<SourceCandidate | null>
}

export const ALL_SOURCES: SourceId[] = ['deezer', 'soulseek', 'usenet', 'torrent', 'youtube']

/**
 * The admin's source order with any source it doesn't mention yet (one
 * added in a later version) slotted in before YouTube, the last resort.
 */
export function completeSourceOrder(order: readonly string[] | null | undefined): SourceId[] {
  const known = (order ?? []).filter((s): s is SourceId => ALL_SOURCES.includes(s as SourceId))
  const out = [...new Set(known)]
  for (const s of ALL_SOURCES) {
    if (out.includes(s)) continue
    const yt = out.indexOf('youtube')
    if (s !== 'youtube' && yt >= 0) out.splice(yt, 0, s)
    else out.push(s)
  }
  return out
}
