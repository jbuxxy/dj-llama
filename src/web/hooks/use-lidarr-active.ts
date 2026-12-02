import { useQuery } from '@tanstack/react-query'
import { getAuthStatus } from '../lib/api'

/**
 * Whether Lidarr is the download engine in use. When it's switched off,
 * everything Lidarr-specific stays out of sight (its connection details are
 * kept for when it's switched back on).
 */
export function useLidarrActive(): boolean {
  const { data } = useQuery({
    queryKey: ['authStatus'],
    queryFn: getAuthStatus,
    staleTime: 60_000,
  })
  return data?.lidarrActive === true
}
