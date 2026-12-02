/**
 * Catalog ids name a release in the service that listed it:
 * "apple:123", "deezer:456", "youtube:MPREb_abc" (YouTube Music browse id).
 */
export const CATALOG_ID_RE = /^(apple|deezer):\d+$|^youtube:[\w-]+$/

export type CatalogSource = 'apple' | 'deezer' | 'youtube'

export const isCatalogId = (id: string | null | undefined): boolean =>
  !!id && CATALOG_ID_RE.test(id)

/** "apple:123" -> ["apple", "123"]; anything else -> null. */
export function parseCatalogId(id: string): [CatalogSource, string] | null {
  if (!isCatalogId(id)) return null
  const i = id.indexOf(':')
  return [id.slice(0, i) as CatalogSource, id.slice(i + 1)]
}
