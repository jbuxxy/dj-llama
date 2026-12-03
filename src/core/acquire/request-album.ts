import type { Catalog, CatalogAlbum } from '@/core/catalog'
import { artistCreditMatches } from '@/core/catalog/match'
import { normalize } from '@/core/targets/playlist-match'

// Finding the catalog album a request or pick names by artist and title
// (older ones carry no catalog id): same artist and title, edition words
// aside, preferring the plain edition.

// Edition words that name the same album: "Views (Deluxe)", "Rumours
// (Super Deluxe Edition)", "OK Computer OKNOTOK 1997 2017" stays distinct.
const EDITION =
  /\s*[([][^)\]]*\b(deluxe|edition|remaster(ed)?|expanded|anniversary|bonus|explicit|clean|version)\b[^)\]]*[)\]]\s*$/i

/** Album title with edition qualifiers and Apple's " - Single"/" - EP" removed. */
export function albumTitleKey(title: string): string {
  let t = title.replace(/\s+-\s+(single|ep)$/i, '')
  for (let i = 0; i < 3; i++) {
    const next = t.replace(EDITION, '')
    if (next === t) break
    t = next
  }
  return normalize(t)
}

function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/**
 * The catalog album that is this release group: same artist and title
 * (edition words aside), preferring the plain edition, the usual track
 * count, and the original year.
 */
export function pickRequestedAlbum(
  albums: CatalogAlbum[],
  want: { artistName: string; title: string; year?: string; trackCount?: number },
): CatalogAlbum | null {
  const key = albumTitleKey(want.title)
  const candidates = albums.filter(
    (a) =>
      albumTitleKey(a.title) === key &&
      (artistCreditMatches(a.artistName, want.artistName) ||
        /^various artists$/i.test(a.artistName)),
  )
  const score = (a: CatalogAlbum) =>
    (normalize(a.title) === normalize(want.title) ? 0 : 1) * 100 +
    (a.isCompilation ? 50 : 0) +
    (want.trackCount && a.trackCount ? Math.abs(a.trackCount - want.trackCount) : 5) +
    (want.year && a.releaseDate && !a.releaseDate.startsWith(want.year) ? 3 : 0)
  return candidates.sort((a, b) => score(a) - score(b))[0] ?? null
}
