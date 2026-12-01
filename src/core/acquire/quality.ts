// Quality selection for the built-in downloader: a 3-handle slider of
// minimum <= preferred <= maximum over four tiers. The downloader aims for
// `preferred`, may go up to `maximum`, and never takes anything below
// `minimum` -- a song with nothing in range stays "not found" (retried
// later) rather than settling for worse.

export const QUALITY_TIERS = ['standard', 'high', 'lossless', 'hires'] as const
export type QualityTier = (typeof QUALITY_TIERS)[number]

export type QualityRange = {
  minimum: QualityTier
  preferred: QualityTier
  maximum: QualityTier
}

export const DEFAULT_QUALITY_RANGE: QualityRange = {
  minimum: 'standard',
  preferred: 'high',
  maximum: 'lossless',
}

export function tierRank(tier: QualityTier): number {
  return QUALITY_TIERS.indexOf(tier)
}

/** Throws unless minimum <= preferred <= maximum, all valid tiers. */
export function assertValidRange(range: QualityRange): void {
  const min = tierRank(range.minimum)
  const pref = tierRank(range.preferred)
  const max = tierRank(range.maximum)
  if (min < 0 || pref < 0 || max < 0) throw new Error('Unknown quality tier')
  if (!(min <= pref && pref <= max)) {
    throw new Error('Quality range must satisfy minimum <= preferred <= maximum')
  }
}

export type AudioFormat = {
  codec: string // e.g. 'flac', 'mp3', 'aac', 'opus', 'alac', 'vorbis'
  bitrateKbps?: number
  bitDepth?: number
}

const LOSSLESS_CODECS = new Set(['flac', 'alac', 'wav', 'pcm', 'aiff', 'ape', 'wavpack'])

/**
 * The tier a concrete file/stream falls in. Lossless is split by bit depth
 * (24-bit and up = hires); lossy by bitrate (>= 250 kbps = high, which keeps
 * AAC 256 and MP3 320 together; everything lower, incl. YouTube's ~128-160
 * opus/AAC, = standard). Lossy below ~96 kbps is rejected outright (null).
 */
export function tierOf(format: AudioFormat): QualityTier | null {
  const codec = format.codec.toLowerCase()
  if (LOSSLESS_CODECS.has(codec) || codec.startsWith('pcm')) {
    return (format.bitDepth ?? 16) >= 24 ? 'hires' : 'lossless'
  }
  const kbps = format.bitrateKbps
  if (kbps == null) return 'standard'
  if (kbps < 96) return null
  return kbps >= 250 ? 'high' : 'standard'
}

export function inRange(tier: QualityTier, range: QualityRange): boolean {
  const r = tierRank(tier)
  return r >= tierRank(range.minimum) && r <= tierRank(range.maximum)
}

/**
 * Distance from preferred, with "one above" sorting ahead of "one below" at
 * the same distance (ties go to the higher tier).
 */
function preferenceKey(tier: QualityTier, range: QualityRange): number {
  const diff = tierRank(tier) - tierRank(range.preferred)
  return Math.abs(diff) * 2 + (diff < 0 ? 1 : 0)
}

export type RankedCandidate = {
  tier: QualityTier
  /** Index of the source in the configured priority order (0 = first). */
  sourcePriority: number
}

/**
 * Picks the candidate to download: within [minimum, maximum], closest to
 * preferred (ties -> higher tier, then source priority). Null when nothing
 * is in range.
 */
export function pickByQuality<T extends RankedCandidate>(
  candidates: T[],
  range: QualityRange,
): T | null {
  let best: T | null = null
  let bestKey = Number.POSITIVE_INFINITY
  for (const c of candidates) {
    if (!inRange(c.tier, range)) continue
    const key = preferenceKey(c.tier, range) * 1000 + c.sourcePriority
    if (key < bestKey) {
      best = c
      bestKey = key
    }
  }
  return best
}

/** True when a candidate is exactly at the preferred tier: searching can stop early. */
export function isPreferred(tier: QualityTier, range: QualityRange): boolean {
  return tier === range.preferred
}

/**
 * The tiers a source can deliver at all; sources outside the range are
 * skipped before searching. E.g. a free Deezer account only delivers
 * 'standard', so with minimum 'high' it isn't searched.
 */
export function sourceCanSatisfy(deliverable: QualityTier[], range: QualityRange): boolean {
  return deliverable.some((t) => inRange(t, range))
}

/**
 * Every in-range candidate, best first (closest to preferred, ties to the
 * higher tier, then source priority) -- so a candidate that fails
 * post-download verification falls through to the next-best one.
 */
export function rankByQuality<T extends RankedCandidate>(
  candidates: T[],
  range: QualityRange,
): T[] {
  return candidates
    .filter((c) => inRange(c.tier, range))
    .map((c, i) => ({ c, key: preferenceKey(c.tier, range) * 1000 + c.sourcePriority, i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.c)
}
