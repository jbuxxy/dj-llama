import { realMbid, syntheticArtistId } from './artist-id'
import type { BrowseArtist } from './browse'

// Who an artist Discover found is, without MusicBrainz: what DJ Llama
// already knows (the artists table, the library -- tagged files carry real
// MusicBrainz ids), otherwise the music catalog (Apple Music, then Deezer).
// A real MusicBrainz id handed over by ListenBrainz or Last.fm is kept; an
// artist found only in the catalog gets a stable DJ Llama id (artist-id.ts).

export type KnownArtist = {
  mbid: string
  name: string
  genres?: string[] | null
  imageUrl?: string | null
  streamingUrls?: Record<string, string> | null
  disambiguation?: string | null
  beginYear?: number | null
  endYear?: number | null
}

export type ArtistIdentity = {
  mbid: string
  name: string
  genres: string[]
  imageUrl?: string
  streamingUrls: Record<string, string>
  disambiguation?: string
  beginYear?: number
  endYear?: number
}

export type ArtistIdentityDeps = {
  knownByMbid: (mbid: string) => Promise<KnownArtist | null>
  knownByName: (name: string) => Promise<KnownArtist | null>
  findCatalogArtist: (name: string) => Promise<BrowseArtist | null>
  /**
   * Specific genres (ListenBrainz by MusicBrainz id, then Last.fm); Apple's
   * broad genres are the fallback. mbid is a real one or undefined.
   */
  tagsFor?: (name: string, mbid?: string) => Promise<string[]>
}

const words = (genres: string[]) =>
  new Set(genres.flatMap((g) => g.toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length > 2))

/**
 * Genres from the suggestion (the AI's guess) share no word with the
 * artist's actual genres: almost always a same-named different artist
 * ("Digital Underground" vs "The Velvet Underground").
 */
export function genresDisagree(suggested: string[], actual: string[]): boolean {
  if (suggested.length === 0 || actual.length === 0) return false
  const a = words(actual)
  return ![...words(suggested)].some((w) => a.has(w))
}

function catalogLinks(artist: BrowseArtist): Record<string, string> {
  const [provider, id] = artist.id.split(':')
  if (provider === 'apple') return { appleMusic: `https://music.apple.com/us/artist/${id}` }
  if (provider === 'deezer') return { deezer: `https://www.deezer.com/artist/${id}` }
  return {}
}

function fromKnown(k: KnownArtist, genres: string[]): ArtistIdentity {
  return {
    mbid: k.mbid,
    name: k.name,
    genres,
    imageUrl: k.imageUrl ?? undefined,
    streamingUrls: k.streamingUrls ?? {},
    disambiguation: k.disambiguation ?? undefined,
    beginYear: k.beginYear ?? undefined,
    endYear: k.endYear ?? undefined,
  }
}

export function createArtistIdentity(deps: ArtistIdentityDeps) {
  const memo = new Map<string, Promise<ArtistIdentity | null>>()

  async function tags(name: string, mbid?: string): Promise<string[]> {
    return deps.tagsFor ? await deps.tagsFor(name, realMbid(mbid)).catch(() => []) : []
  }

  async function identifyNow(
    name: string,
    mbidHint: string | undefined,
    suggestedGenres: string[],
  ): Promise<ArtistIdentity | null> {
    const known =
      (mbidHint ? await deps.knownByMbid(mbidHint).catch(() => null) : null) ??
      (await deps.knownByName(name).catch(() => null))
    if (known) {
      const genres = known.genres?.length ? known.genres : await tags(known.name, known.mbid)
      return fromKnown(known, genres)
    }

    const found = await deps.findCatalogArtist(name).catch(() => null)
    const lastfm = await tags(found?.name ?? name, mbidHint)
    const genres = lastfm.length > 0 ? lastfm : (found?.genres ?? [])
    if (!found) {
      // Not in any catalog: nothing could be downloaded anyway, unless a
      // real MusicBrainz id came with it (ListenBrainz/Last.fm).
      return mbidHint ? { mbid: mbidHint, name, genres, streamingUrls: {} } : null
    }
    if (genresDisagree(suggestedGenres, genres)) return null
    return {
      mbid: mbidHint ?? syntheticArtistId(found.id),
      name: found.name,
      genres,
      imageUrl: found.imageUrl,
      streamingUrls: catalogLinks(found),
    }
  }

  return {
    /** One lookup per artist per scan, however many suggestions name them. */
    identify(name: string, mbidHint?: string, suggestedGenres: string[] = []) {
      const key = `${mbidHint ?? ''}|${name.toLowerCase()}`
      let p = memo.get(key)
      if (!p) {
        p = identifyNow(name, mbidHint, suggestedGenres)
        memo.set(key, p)
      }
      return p
    },
  }
}

export type ArtistIdentityService = ReturnType<typeof createArtistIdentity>
