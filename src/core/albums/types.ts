/** One of an artist's releases, as the album pickers rank them. */
export type AlbumRelease = {
  id: string
  title: string
  /** 'Album' | 'EP' | 'Single' ... */
  type: string
  firstReleaseDate?: string
  /** e.g. ["Compilation"], ["Live"] -- present when this isn't a plain studio release. */
  secondaryTypes?: string[]
}
