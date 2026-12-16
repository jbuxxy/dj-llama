import { useQuery } from '@tanstack/react-query'
import { getSourceAlerts, type SourceAlert } from '../lib/api'
import { queryKeys } from '../lib/query-keys'

const EMPTY: SourceAlert[] = []

/**
 * Download getters (Deezer, Soulseek, Usenet, YouTube) that are down or need
 * a fresh login. Admin-only: they're the ones who can fix it. Shared by the
 * dashboard banner and the badge on the profile button (one fetch, one cache).
 */
export function useSourceAlerts(isAdmin: boolean | undefined): SourceAlert[] {
  const { data } = useQuery({
    queryKey: queryKeys.sourceAlerts,
    queryFn: getSourceAlerts,
    enabled: !!isAdmin,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  })
  return data?.alerts ?? EMPTY
}
