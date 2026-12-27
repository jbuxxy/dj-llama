// Provider-neutral music catalog: what DJ Llama needs to know about a
// recording and the albums it appears on, from whichever service answers
// (Apple Music first -- see the provider chain in ./index.ts). Recordings
// are keyed by ISRC and albums by UPC so no single database (MusicBrainz)
// has to know a song before it can be found or fetched.

export type CatalogProviderId = 'apple' | 'tidal' | 'deezer' | 'youtube' | 'musicbrainz'

export type CatalogAlbum = {
  provider: CatalogProviderId
  id: string
  title: string
  artistName: string
  /** ISO date (YYYY-MM-DD or YYYY). Apple carries original dates; Deezer often reissue dates. */
  releaseDate?: string
  upc?: string
  isCompilation?: boolean
  isSingle?: boolean
  /** The soundtrack of the film or show the song names: "(From ...)". */
  isSoundtrack?: boolean
  trackCount?: number
  coverUrl?: string
}

export type CatalogTrack = {
  provider: CatalogProviderId
  id: string
  title: string
  artistName: string
  isrc?: string
  durationMs?: number
  trackNumber?: number
  discNumber?: number
  album?: CatalogAlbum
}

export interface CatalogProvider {
  id: CatalogProviderId
  /** Free-text search for a recording; returns every version the provider lists. */
  searchTrack(artistName: string, title: string): Promise<CatalogTrack[]>
  /** Every release a recording appears on, by ISRC. */
  byIsrc?(isrc: string): Promise<CatalogTrack[]>
  /** An album's full tracklist (used to confirm an album really contains the song). */
  albumTracks?(albumId: string): Promise<CatalogTrack[]>
  /** Albums by barcode -- the exact edition a MusicBrainz release names. */
  albumsByUpc?(upcs: string[]): Promise<CatalogAlbum[]>
  /** Free-text album search (requests whose barcode the provider doesn't list). */
  searchAlbum?(artistName: string, title: string): Promise<CatalogAlbum[]>
  /** An artist's albums, newest first (following an artist for new releases). */
  artistAlbums?(artistName: string): Promise<CatalogAlbum[]>
}
