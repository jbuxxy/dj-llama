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
export function titleVariants(title: string, artistName?: string): string[] {
  const out = [title]
  const m = title.match(/^(.+?):\s+(.+)$/)
  if (m) {
    for (const part of [m[2] as string, m[1] as string]) {
      if (standsAlone(part)) out.push(part.trim())
    }
  }
  // "The Very Best of UB40" is "The Very Best Of" in UB40's own catalog.
  if (artistName) {
    const name = artistName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const t of [...out]) {
      const without = t
        .replace(new RegExp(`\\s*(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])\\s*`, 'iu'), ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (without !== t && standsAlone(without)) out.push(without)
    }
  }
  return [...new Set(out)]
}

/**
 * Names a release or a folder may carry: the full title, then its main
 * title before a colon ("Gimme Some Truth" for "Gimme Some Truth: The
 * Ultimate Mixes"). Never the part after the colon alone -- "The Musical"
 * would match any musical.
 */
export function releaseTitleVariants(title: string): string[] {
  const out = [title]
  const main = title.match(/^(.+?):\s+.+$/)?.[1]
  if (main && standsAlone(main)) out.push(main.trim())
  return out
}

// Edition words that name the same album: "Views (Deluxe)", "Rumours
// (Super Deluxe Edition)", "OK Computer OKNOTOK 1997 2017" stays distinct.
const EDITION =
  /\s*[([][^)\]]*\b(deluxe|edition|remaster(ed)?|expanded|anniversary|bonus|explicit|clean|version)\b[^)\]]*[)\]]\s*$/i

/**
 * Album title for comparing across catalogs: edition qualifiers, Apple's
 * " - Single"/" - EP", a label's "X Presents" and punctuation removed
 * ("Everybody Else Is Doing It, So Why Can't We?" is the same record
 * without the comma and question mark).
 */
// A language or regional edition is a different record, even when the
// bracket also says "Deluxe Edition": "The Little Mermaid (Mandarin Chinese
// Original Motion Picture Soundtrack/Deluxe Edition)" is not the English one.
const LANGUAGE_EDITION =
  /[([][^)\]]*\b(mandarin|cantonese|chinese|japanese|korean|spanish|español|latino|latin american|french|français|german|deutsch|italian|portuguese|brazilian|dutch|swedish|russian|hindi|tamil|telugu|thai|polish|turkish|arabic|hebrew)\b[^)\]]*[)\]]/i

/** The title without Apple's " - Single"/" - EP" or edition brackets, as written. */
export function stripEdition(title: string): string {
  let t = title.replace(/\s+-\s+(single|ep)$/i, '')
  for (let i = 0; i < 3; i++) {
    if (LANGUAGE_EDITION.test(t.match(/[([][^)\]]*[)\]]\s*$/)?.[0] ?? '')) break
    const next = t.replace(EDITION, '')
    if (next === t) break
    t = next
  }
  return t.trim() || title
}

export function albumTitleKey(title: string): string {
  let t = stripEdition(title)
  t = t.replace(/^.+?\s+presents:?\s+(?=\S)/i, '')
  const n = normalize(t)
  // A title that is only symbols ("÷") keeps them.
  const bare = n
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return bare || n
}

/**
 * The song's album is this album: same title, edition words aside, or one
 * extending it ("Walt Disney World Official Album" / "... (Deluxe)"). Lets a
 * search accept a song credited to someone else when it sits on the right
 * album -- soundtracks and compilations credit performers, not composers.
 */
export function sameAlbum(candidate: string | null | undefined, wanted: string | null | undefined) {
  if (!candidate || !wanted) return false
  const c = albumTitleKey(candidate)
  const w = albumTitleKey(wanted)
  return !!w && (c === w || c.startsWith(`${w} `) || w.startsWith(`${c} `))
}
