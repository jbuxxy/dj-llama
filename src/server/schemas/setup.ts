import * as z from 'zod'
import { preferencesSchema } from './settings'

// Setup wizard accepts a bunch of fields, most optional, with
// conditional-require rules enforced in the handler (e.g., lidarrApiKey
// required when lidarrUrl is set). The schema normalizes types and caps
// length so opaque blobs cannot slip through.
export const setupCompleteSchema = z
  .object({
    // Global settings (filtered via allowlist in handler)
    lidarrUrl: z.string().max(2048).optional(),
    lidarrApiKey: z.string().max(200).optional(),
    skipTlsVerify: z.boolean().optional(),
    // Which engine downloads music: the built-in downloader (default) or Lidarr.
    downloadEngine: z.enum(['builtin', 'lidarr']).optional(),
    aiProvider: z.string().max(64).optional(),
    aiApiKey: z.string().max(500).nullish(),
    aiModel: z.string().max(200).optional(),
    aiBaseUrl: z.string().max(2048).nullish(),
    preferences: preferencesSchema.optional(),
  })
  .strip()
