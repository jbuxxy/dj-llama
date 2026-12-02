import { createHash } from 'node:crypto'

// Artists Discover finds through Apple Music/Deezer rather than MusicBrainz
// still need a stable uuid: the artists table, blocks, rejections, images
// and the Taste Map are all keyed by one. These ids are UUID version 5
// (SHA-1 of the catalog id under DJ Llama's own namespace); MusicBrainz ids
// are version 4, so the two never collide and can always be told apart.
// A synthetic id must never be sent to MusicBrainz, ListenBrainz, fanart.tv
// or Lidarr, or written into file tags -- check isSyntheticArtistId.

const NAMESPACE = Buffer.from('6d6a6c6c616d612d617274697374730a', 'hex') // "djllama-artists\n"

/** Stable uuid for an artist known only by catalog id ("apple:123") or, failing that, name. */
export function syntheticArtistId(key: string): string {
  const hash = createHash('sha1').update(NAMESPACE).update(key.toLowerCase()).digest()
  const b = Buffer.from(hash.subarray(0, 16))
  b[6] = ((b[6] as number) & 0x0f) | 0x50 // version 5
  b[8] = ((b[8] as number) & 0x3f) | 0x80 // RFC 4122 variant
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** True for ids made by syntheticArtistId (version 5); MusicBrainz ids are version 4. */
export function isSyntheticArtistId(id: string | null | undefined): boolean {
  return !!id && /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
}

/** The id to hand to anything MusicBrainz-based: a real MBID, or undefined. */
export const realMbid = (id: string | null | undefined): string | undefined =>
  id && !isSyntheticArtistId(id) ? id : undefined
