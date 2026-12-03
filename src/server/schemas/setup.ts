import * as z from 'zod'
import { preferencesSchema } from './settings'

// Setup wizard accepts a few fields, all optional, with conditional-require
// rules enforced in the handler (aiModel required when aiProvider is set).
// The schema normalizes types and caps length so opaque blobs cannot slip
// through.
export const setupCompleteSchema = z
  .object({
    // Global settings (filtered via allowlist in handler)
    aiProvider: z.string().max(64).optional(),
    aiApiKey: z.string().max(500).nullish(),
    aiModel: z.string().max(200).optional(),
    aiBaseUrl: z.string().max(2048).nullish(),
    preferences: preferencesSchema.optional(),
  })
  .strip()
