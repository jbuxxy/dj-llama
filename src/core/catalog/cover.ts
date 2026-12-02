const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A recommended album's cover: the stored one (albums picked from Apple
 * Music), else the Cover Art Archive for a MusicBrainz release group.
 */
export function albumCoverUrl(
  albumId: string | null | undefined,
  storedCover?: string | null,
  size: 250 | 500 = 500,
): string | null {
  if (storedCover) return storedCover
  return albumId && MBID.test(albumId)
    ? `https://coverartarchive.org/release-group/${albumId}/front-${size}`
    : null
}
