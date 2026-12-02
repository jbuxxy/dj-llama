import type { CatalogAlbum } from '@/core/catalog'
import { isAlternateVersionCandidate } from '@/core/targets/playlist-match'

/**
 * A followed artist's release worth fetching: a new album or EP of their
 * own music -- not a single (Apple's flag is unreliable in artist listings,
 * so the " - Single" title counts too), a live record, a remix collection
 * or a compilation.
 */
export function isNewMusic(album: Pick<CatalogAlbum, 'title' | 'isSingle' | 'isCompilation'>) {
  if (album.isSingle || album.isCompilation) return false
  if (/\s-\s*single$/i.test(album.title)) return false
  if (/\bremix(es|ed)?\b|\bgreatest hits\b|\bbest of\b/i.test(album.title)) return false
  return !isAlternateVersionCandidate({ title: '', album: album.title })
}
