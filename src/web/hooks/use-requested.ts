import { type QueryClient, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { queryKeys } from '@/web/lib/query-keys'
import {
  type CreateRequestInput,
  listRequested,
  type RequestedItem,
  type RequestedState,
} from '../lib/api'

type Subject = {
  kind: string
  albumId?: string | null
  artistName?: string
  trackTitle?: string | null
}

/** Names what a request is for, the way the server spots a repeat request. */
export function requestedKey(s: Subject): string | null {
  if (s.kind === 'album') return s.albumId ? `album:${s.albumId}` : null
  if (s.kind === 'track' && s.trackTitle) {
    return `track:${(s.artistName ?? '').toLowerCase()}::${s.trackTitle.toLowerCase()}`
  }
  return null
}

/**
 * What the caller has already asked for, so Request buttons show where it
 * stands. Lives under queryKeys.requests, so realtime events, dismissals and
 * approvals refresh it like every other request view.
 */
export function useRequested(): (subject: Subject) => RequestedState | undefined {
  const { data } = useQuery({ queryKey: queryKeys.requests.requested, queryFn: listRequested })
  return useMemo(() => {
    const states = new Map<string, RequestedState>()
    for (const item of data?.items ?? []) {
      const key = requestedKey(item)
      if (key) states.set(key, item.state)
    }
    return (subject) => states.get(requestedKey(subject) ?? '')
  }, [data])
}

/** Shows a request that just went through right away, ahead of the refetch. */
export function markRequested(
  queryClient: QueryClient,
  input: CreateRequestInput,
  status: string,
): void {
  if (input.kind === 'artist' || (status !== 'pending' && status !== 'dispatched')) return
  const item: RequestedItem = {
    kind: input.kind,
    albumId: input.albumId ?? null,
    artistName: input.artistName,
    trackTitle: input.trackTitle ?? null,
    state: status,
  }
  queryClient.setQueryData<{ items: RequestedItem[] }>(queryKeys.requests.requested, (old) => ({
    items: [...(old?.items ?? []), item],
  }))
}
