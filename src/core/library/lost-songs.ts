import {
  artistNamesMatch,
  normalize,
  stripFeaturing,
  stripTrailingParenthetical,
} from '@/core/targets/playlist-match'

const plain = (title: string) => normalize(stripTrailingParenthetical(stripFeaturing(title)))

/** Whether a song named by a playlist is one whose file is only missing. */
export function createLostSongs(
  missing: Array<{ artistName: string; albumArtist: string | null; title: string }>,
): (artistName: string, title: string) => boolean {
  const byTitle = new Map<string, string[]>()
  for (const m of missing) {
    const artists = [m.artistName, m.albumArtist].filter((a): a is string => !!a)
    byTitle.set(plain(m.title), [...(byTitle.get(plain(m.title)) ?? []), ...artists])
  }
  // One credit naming the other counts: "Dr. Dre" and "Dr. Dre feat. Eminem".
  const within = (a: string, b: string) => a.length > 2 && ` ${b} `.includes(` ${a} `)
  return (artistName, title) => {
    const wanted = normalize(artistName)
    return (byTitle.get(plain(title)) ?? []).some((a) => {
      const have = normalize(a)
      return artistNamesMatch(a, artistName) || within(have, wanted) || within(wanted, have)
    })
  }
}
