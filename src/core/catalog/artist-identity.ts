import { artistKeyFor } from './artist-id'
import type { BrowseArtist } from './browse'

// Who an artist Discover found is, without MusicBrainz: what DJ Llama
// already knows (the artists table, the library), otherwise the music
// catalog (Apple Music, then Deezer). New artists get a DJ Llama key from
// their catalog id (artist-id.ts); a MusicBrainz id handed over by
// ListenBrainz or a tagged file is kept alongside, never as the key.

export type KnownArtist = {
  /** Set when the artist is already in the artists table. */
  artistKey?: string
  musicbrainzId?: string | null
  catalogArtistId?: string | null
  name: string
  genres?: string[] | null
  imageUrl?: string | null
  streamingUrls?: Record<string, string> | null
  disambiguation?: string | null
  beginYear?: number | null
  endYear?: number | null
}

export type ArtistIdentity = {
  artistKey: string
  musicbrainzId?: string
  catalogArtistId?: string
  name: string
  genres: string[]
  imageUrl?: string
  streamingUrls: Record<string, string>
  disambiguation?: string
  beginYear?: number
  endYear?: number
}

export type ArtistIdentityDeps = {
  /** An artists-table row by catalog id or MusicBrainz id. */
  knownByIds: (ids: {
    catalogArtistId?: string
    musicbrainzId?: string
  }) => Promise<KnownArtist | null>
  /** An artists-table row by name, else a tagged library artist (no artistKey yet). */
  knownByName: (name: string) => Promise<KnownArtist | null>
  findCatalogArtist: (name: string) => Promise<BrowseArtist | null>
  /**
   * Specific genres (ListenBrainz, by MusicBrainz id); Apple's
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

function fromKnown(k: KnownArtist & { artistKey: string }, genres: string[]): ArtistIdentity {
  return {
    artistKey: k.artistKey,
    musicbrainzId: k.musicbrainzId ?? undefined,
    catalogArtistId: k.catalogArtistId ?? undefined,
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

  async function tags(name: string, musicbrainzId?: string | null): Promise<string[]> {
    return deps.tagsFor ? await deps.tagsFor(name, musicbrainzId ?? undefined).catch(() => []) : []
  }

  async function identifyNow(
    name: string,
    mbidHint: string | undefined,
    suggestedGenres: string[],
  ): Promise<ArtistIdentity | null> {
    const known =
      (mbidHint ? await deps.knownByIds({ musicbrainzId: mbidHint }).catch(() => null) : null) ??
      (await deps.knownByName(name).catch(() => null))
    if (known?.artistKey) {
      const genres = known.genres?.length
        ? known.genres
        : await tags(known.name, known.musicbrainzId)
      return fromKnown({ ...known, artistKey: known.artistKey }, genres)
    }
    // A tagged library artist not stored yet brings its MusicBrainz id along.
    const musicbrainzId = mbidHint ?? known?.musicbrainzId ?? undefined

    const found = await deps.findCatalogArtist(known?.name ?? name).catch(() => null)
    if (found) {
      const stored = await deps.knownByIds({ catalogArtistId: found.id }).catch(() => null)
      if (stored?.artistKey) {
        const genres = stored.genres?.length
          ? stored.genres
          : await tags(stored.name, stored.musicbrainzId ?? musicbrainzId)
        return fromKnown({ ...stored, artistKey: stored.artistKey }, genres)
      }
    }
    const specific = await tags(found?.name ?? name, musicbrainzId)
    const genres = specific.length > 0 ? specific : (found?.genres ?? [])
    if (!found) {
      // Not in any catalog: nothing could be downloaded anyway, unless a
      // real MusicBrainz id came with it (ListenBrainz, a tagged file).
      return musicbrainzId
        ? {
            artistKey: artistKeyFor({ musicbrainzId, name }),
            musicbrainzId,
            name,
            genres,
            streamingUrls: {},
          }
        : null
    }
    if (genresDisagree(suggestedGenres, genres)) return null
    return {
      artistKey: artistKeyFor({ catalogArtistId: found.id, name: found.name }),
      musicbrainzId,
      catalogArtistId: found.id,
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
