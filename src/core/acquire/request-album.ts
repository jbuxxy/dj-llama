import type { Catalog, CatalogAlbum } from '@/core/catalog'
import { artistCreditMatches } from '@/core/catalog/match'
import type { MBReleaseGroupDetail } from '@/core/clients/musicbrainz'
import { normalize } from '@/core/targets/playlist-match'
import { errMsg } from '@/core/validation'

// Album requests and recommendations name an album by its MusicBrainz
// release group. To download it, find the same album in the catalog: by
// barcode first (exact edition), then by title. When no catalog lists it,
// MusicBrainz's own tracklist is enough to search the sources -- a request
// never fails just because Apple doesn't carry the album.

export type PlannedTrack = {
  title: string
  trackNumber?: number
  discNumber?: number
  isrc?: string
  durationMs?: number
}

export type PlannedAlbum = {
  album: CatalogAlbum
  tracks: PlannedTrack[]
  musicbrainz: { releaseGroupId: string; artistId?: string }
}

export type RequestAlbumDeps = {
  catalog: Pick<Catalog, 'albumsByUpc' | 'searchAlbum' | 'albumTracks'>
  mb: {
    getReleaseGroupDetail(id: string): Promise<MBReleaseGroupDetail | null>
    getReleaseTracks(
      id: string,
    ): Promise<Array<{ title: string; position: string; length?: number }>>
  }
  log?: (msg: string) => void
}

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

export async function resolveRequestedAlbum(
  deps: RequestAlbumDeps,
  req: { artistName: string; artistMbid?: string; releaseGroupMbid: string; title?: string },
): Promise<PlannedAlbum | null> {
  const log = deps.log ?? (() => {})
  const detail = await deps.mb.getReleaseGroupDetail(req.releaseGroupMbid).catch((err) => {
    log(`MusicBrainz lookup of ${req.releaseGroupMbid} failed: ${errMsg(err)}`)
    return null
  })
  const title = detail?.title ?? req.title
  if (!title) return null
  const musicbrainz = { releaseGroupId: req.releaseGroupMbid, artistId: req.artistMbid }
  const official = (detail?.releases ?? []).filter((r) => r.status !== 'Bootleg')
  const want = {
    artistName: req.artistName,
    title,
    year: detail?.firstReleaseDate?.slice(0, 4),
    trackCount: median(official.map((r) => r.trackCount).filter((n) => n > 0)),
  }

  // 1. Exact edition by barcode (earliest releases first).
  const barcodes = [
    ...new Set(
      [...official]
        .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'))
        .map((r) => r.barcode)
        .filter((b): b is string => !!b),
    ),
  ]
  let album: CatalogAlbum | null = null
  if (barcodes.length > 0) {
    const byUpc = await deps.catalog.albumsByUpc(barcodes)
    album =
      pickRequestedAlbum(byUpc, want) ??
      byUpc.find((a) => artistCreditMatches(a.artistName, req.artistName)) ??
      null
  }
  // 2. Title search.
  if (!album)
    album = pickRequestedAlbum(await deps.catalog.searchAlbum(req.artistName, title), want)

  if (album) {
    const tracks = await deps.catalog.albumTracks(album)
    if (tracks.length > 0) {
      return {
        album,
        musicbrainz,
        tracks: tracks.map((t) => ({
          title: t.title,
          trackNumber: t.trackNumber,
          discNumber: t.discNumber,
          isrc: t.isrc,
          durationMs: t.durationMs,
        })),
      }
    }
  }

  // 3. No catalog has it: MusicBrainz's own tracklist.
  const mbTracks = await deps.mb.getReleaseTracks(req.releaseGroupMbid).catch(() => [])
  if (mbTracks.length === 0) return null
  return {
    album: {
      provider: 'musicbrainz',
      id: req.releaseGroupMbid,
      title,
      artistName: req.artistName,
      releaseDate: detail?.firstReleaseDate,
      trackCount: mbTracks.length,
    },
    musicbrainz,
    tracks: mbTracks.map((t, i) => ({
      title: t.title,
      trackNumber: Number.parseInt(t.position, 10) || i + 1,
      durationMs: t.length,
    })),
  }
}
