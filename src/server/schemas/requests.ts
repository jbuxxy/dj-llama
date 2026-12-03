import * as z from 'zod'
import { CATALOG_ID_RE } from '@/core/catalog/ids'
import { stripControlChars } from '@/core/text/strip-control-chars'
import { MBID_RE } from '@/core/validation'
import { idParamSchema } from './validator'

export const requestIdParamSchema = idParamSchema

export const mbidSchema = z.string().regex(MBID_RE, 'must be a valid MusicBrainz ID')

export const mbidParamSchema = z.object({ mbid: mbidSchema })

export const searchRequestQuerySchema = z.object({
  q: z
    .string()
    .transform((s) => stripControlChars(s).trim())
    .pipe(z.string().min(1).max(200)),
})

const catalogIdSchema = z.string().regex(CATALOG_ID_RE)

// Search & Request names things by catalog id ("apple:123"); Discover picks
// and older clients by MusicBrainz id. Either identifies the subject.
export const createRequestSchema = z
  .object({
    kind: z.enum(['artist', 'album', 'track']),
    artistMbid: mbidSchema.optional(),
    artistId: catalogIdSchema.optional(),
    artistName: z.string().min(1).max(500),
    releaseGroupMbid: mbidSchema.optional(),
    albumId: catalogIdSchema.optional(),
    albumTitle: z.string().min(1).max(500).optional(),
    // kind = 'track': the song; its album is decided when it's fetched.
    trackTitle: z.string().min(1).max(500).optional(),
    isrc: z.string().max(20).optional(),
    durationMs: z
      .number()
      .int()
      .positive()
      .max(24 * 3600 * 1000)
      .optional(),
    coverUrl: z.string().url().max(2000).optional(),
    // kind = 'artist': the whole discography ('all'), new releases downloaded
    // automatically ('new'), or new releases that each ask first ('new_ask').
    monitorOption: z.enum(['all', 'new', 'new_ask']).optional(),
    // An admin's own discography/follow is fetched right away only once confirmed.
    confirmed: z.boolean().optional(),
  })
  .refine((v) => v.kind !== 'album' || ((v.releaseGroupMbid || v.albumId) && v.albumTitle), {
    message: 'An album request needs an album id and title',
    path: ['albumId'],
  })
  .refine((v) => v.kind !== 'track' || v.trackTitle, {
    message: 'A song request needs its title',
    path: ['trackTitle'],
  })

export const listRequestsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  libraryStatus: z.enum(['open', 'in_library']).optional(),
})

export const rejectRequestSchema = z.object({
  rejectionReason: z
    .string()
    .transform((s) => stripControlChars(s).trim())
    .pipe(z.string().max(400))
    .optional(),
})
