import { normalize } from '@/core/targets/playlist-match'

// Album titles that catalogs list differently from how Lidarr/MusicBrainz
// name them.

/**
 * A bundle of several albums sold as one ("2 for 1: A + B", "A / B / C"),
 * split into the albums it contains; null when the title names one album.
 */
export function splitBundle(title: string): string[] | null {
  const body = title.replace(/^\s*\d+\s*(?:for|in)\s*1\s*:\s*/i, '')
  // "+" only separates albums after an explicit "2 for 1:"; plain titles
  // use " / " (MusicBrainz's style for combined releases).
  const sep = body === title ? /\s+\/\s+/ : /\s+[/+]\s+/
  const parts = body
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean)
  return parts.length >= 2 ? parts : null
}

/** Enough of a title to name a record on its own: two words, one of them a real word. */
function standsAlone(part: string): boolean {
  const words = normalize(part).split(' ').filter(Boolean)
  return words.length >= 2 && words.some((w) => /^[a-z]{3,}$/.test(w))
}

/**
 * The title, then the names the same record is often listed under:
 * "Eels With Strings: Live at Town Hall" is "Live at Town Hall" on YouTube
 * Music, and "Always New Depths: The Complete ..." may be just its main title.
 */
export function titleVariants(title: string): string[] {
  const out = [title]
  const m = title.match(/^(.+?):\s+(.+)$/)
  if (m) {
    for (const part of [m[2] as string, m[1] as string]) {
      if (standsAlone(part)) out.push(part.trim())
    }
  }
  return [...new Set(out)]
}
