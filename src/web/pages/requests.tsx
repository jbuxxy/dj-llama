import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Disc3,
  Download,
  Inbox,
  ListMusic,
  Loader2,
  Music,
  Plus,
  RotateCcw,
  SearchIcon,
  User as UserIcon,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { queryKeys } from '@/web/lib/query-keys'
import { ConfirmDialog } from '../components/confirm-dialog'
import { DiscographyDialog } from '../components/discography-dialog'
import { PagerBar } from '../components/pager-bar'
import { ActivitySection, useDownloadQueue } from '../components/requests/activity-section'
import { NowDownloadingBar } from '../components/requests/now-downloading-bar'
import { RequestedBadge } from '../components/requests/requested-badge'
import {
  RequestsNav,
  type RequestsNavItem,
  type RequestsTab,
} from '../components/requests/requests-nav'
import { StrandedHandover } from '../components/requests/stranded-handover'
import { Button } from '../components/ui/button'
import { Card, CardContent } from '../components/ui/card'
import { Segmented } from '../components/ui/segmented'
import { useDebouncedValue } from '../hooks/use-debounced-value'
import { useMe } from '../hooks/use-me'
import { markRequested, useRequested } from '../hooks/use-requested'
import {
  approveRequest,
  createRequest,
  dismissAllInLibraryRequests,
  dismissRequest,
  getCurrentUser,
  listMyRequests,
  listPendingRequests,
  type PendingRequestRecord,
  type RequestRecord,
  type RequestSearchAlbum,
  type RequestSearchTrack,
  rejectRequest,
  retryFailedRequests,
  retryRequest,
  searchRequestable,
  searchTracksRequestable,
} from '../lib/api'
import { requestOutcomeMessage } from '../lib/request-outcome'

type SearchMode = 'artists' | 'tracks'

const TAB_HINT: Record<RequestsTab, string> = {
  search: 'Find an artist, album or song and request it.',
  queue: "What's downloading, what's next, and anything that needs a hand.",
  approvals: 'Requests from other people, waiting for your OK.',
  mine: "Everything you've asked for and where it stands.",
}

const SEARCH_MODE_KEY = 'djllama:requests-mode'
const SEARCH_QUERY_KEY = 'djllama:requests-query'
const SEARCH_TRACK_KEY = 'djllama:requests-track-query'

const MY_REQUESTS_PAGE_SIZE = 10

const RELEASE_KIND_LABEL: Record<string, string> = {
  album: 'Album',
  ep: 'EP',
  single: 'Single',
  compilation: 'Compilation',
  live: 'Live',
}

const REQUEST_STATUS_LABEL: Record<RequestRecord['status'], string> = {
  pending: 'Waiting for Approval',
  dispatched: 'Requested',
  failed: "Couldn't Start",
  rejected: 'Rejected',
}

function statusBadgeClass(status: RequestRecord['status']): string {
  switch (status) {
    case 'dispatched':
      return 'bg-approve/10 text-approve'
    case 'rejected':
      return 'bg-reject/10 text-reject'
    case 'failed':
      return 'bg-reject/10 text-reject'
    default:
      return 'bg-bg text-muted border border-border'
  }
}

// The real failure reason lives in per-target targetActions (e.g.
// { "downloader-builtin": { status: "failed", error: "..." } }),
// not on the request row itself -- surfaced here since it used to be fetched
// and silently discarded.
function requestFailureReason(req: RequestRecord): string | null {
  if (!req.targetActions) return null
  for (const action of Object.values(req.targetActions)) {
    const error = (action as { error?: unknown } | null)?.error
    if (typeof error === 'string' && error.trim()) return error
  }
  return null
}

/** What a request is for, as its row's title and subtitle. */
export function requestTitle(req: RequestRecord): string {
  if (req.kind === 'album') return req.albumTitle ?? req.artistName
  if (req.kind === 'track') return req.trackTitle ?? req.artistName
  return req.artistName
}
export function requestSubtitle(req: RequestRecord): string {
  if (req.kind === 'album' || req.kind === 'track') return req.artistName
  if (req.kind === 'playlist') return `${req.albumTitle ?? 'Missing songs'} · playlist`
  return req.monitorOption === 'new'
    ? 'New releases from now on'
    : req.monitorOption === 'new_ask'
      ? 'New releases, each asks first'
      : 'Whole discography'
}

/** Members get a plain explanation; admins see what actually went wrong. */
function friendlyFailure(req: RequestRecord, admin: boolean): string | null {
  const raw = requestFailureReason(req)
  if (admin) return raw
  if (req.status !== 'failed') return null
  return "The download couldn't start. Try again, or it'll be looked at by an admin."
}

function hasDispatchedTarget(req: RequestRecord): boolean {
  if (!req.targetActions) return false
  return Object.values(req.targetActions).some((action) => {
    const status = (action as { status?: unknown } | null)?.status
    return status === 'added' || status === 'queued'
  })
}

// coverUrl can point somewhere an off-network browser can't load (older
// rows held a self-hosted proxy path) even though the server-side request
// that built the URL succeeded fine. coverartarchive.org
// is a public CDN with no such dependency, so it's the fallback on an actual
// *load* failure here -- not just when coverUrl is absent to begin with,
// which is what the previous version of this component did (a `??` only
// engages when the left side is null/undefined, so a present-but-unreachable
// coverUrl never actually fell through to the archive).
function CoverThumb({
  coverUrl,
  releaseGroupMbid,
  shape,
  placeholderIcon: Icon,
}: {
  coverUrl?: string | null
  releaseGroupMbid?: string | null
  shape: 'square' | 'circle'
  placeholderIcon: typeof Disc3
}) {
  const [primaryFailed, setPrimaryFailed] = useState(false)
  const [archiveFailed, setArchiveFailed] = useState(false)
  const archiveUrl = releaseGroupMbid
    ? `https://coverartarchive.org/release-group/${releaseGroupMbid}/front-500`
    : null
  const displayUrl = coverUrl && !primaryFailed ? coverUrl : !archiveFailed ? archiveUrl : null
  const sizeClass =
    shape === 'square'
      ? 'w-12 h-12 rounded object-cover flex-shrink-0'
      : 'w-12 h-12 rounded-full object-cover flex-shrink-0'
  const placeholderClass =
    shape === 'square'
      ? 'w-12 h-12 rounded bg-bg flex items-center justify-center flex-shrink-0'
      : 'w-12 h-12 rounded-full bg-bg flex items-center justify-center flex-shrink-0'

  if (displayUrl) {
    return (
      <img
        src={displayUrl}
        alt=""
        className={sizeClass}
        onError={() => (displayUrl === coverUrl ? setPrimaryFailed(true) : setArchiveFailed(true))}
      />
    )
  }
  return (
    <div className={placeholderClass}>
      <Icon size={20} className="text-muted" />
    </div>
  )
}

function RequestThumb({ req }: { req: RequestRecord }) {
  return (
    <CoverThumb
      coverUrl={req.coverUrl}
      releaseGroupMbid={req.kind === 'album' ? req.releaseGroupMbid : null}
      shape={req.kind === 'artist' ? 'circle' : 'square'}
      placeholderIcon={
        req.kind === 'artist' ? UserIcon : req.kind === 'playlist' ? ListMusic : Disc3
      }
    />
  )
}

// Failure/rejection reasons are often long error strings that a
// one-line truncate cuts to "The operation was ..." -- tap to read the rest.
function ExpandableReason({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={() => setExpanded((v) => !v)}
      className={`block w-full text-left text-xs text-reject ${
        expanded ? 'whitespace-normal break-words' : 'truncate'
      }`}
    >
      {text}
    </button>
  )
}

function RequestRow({
  req,
  admin,
  onRetry,
  retrying,
  onDismiss,
  dismissing,
}: {
  req: RequestRecord
  admin: boolean
  onRetry?: () => void
  retrying?: boolean
  onDismiss?: () => void
  dismissing?: boolean
}) {
  const failureReason = req.status === 'failed' ? friendlyFailure(req, admin) : null

  return (
    <div className="flex items-center justify-between gap-3 p-3 rounded-lg border border-border bg-surface">
      <div className="flex items-center gap-3 min-w-0">
        <RequestThumb req={req} />
        <div className="min-w-0">
          <p className="text-sm font-medium text-text truncate">{requestTitle(req)}</p>
          <p className="text-xs text-muted truncate">{requestSubtitle(req)}</p>
          {/* Phones: status sits under the title so the title keeps its width. */}
          <p className="sm:hidden text-xs mt-0.5">
            <span
              className={`inline-block px-2 py-0.5 rounded-full ${req.libraryConfirmedAt ? 'bg-approve/15 text-approve' : statusBadgeClass(req.status)}`}
            >
              {req.libraryConfirmedAt ? 'Added to Library' : REQUEST_STATUS_LABEL[req.status]}
            </span>
          </p>
          {req.status === 'rejected' && req.rejectionReason && (
            <ExpandableReason text={req.rejectionReason} />
          )}
          {failureReason && <ExpandableReason text={failureReason} />}
        </div>
      </div>
      <div className="flex items-center gap-1.5 flex-shrink-0">
        {req.libraryConfirmedAt ? (
          <span className="hidden sm:inline text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve">
            Added to Library
          </span>
        ) : (
          <span
            className={`hidden sm:inline text-xs px-2 py-0.5 rounded-full ${statusBadgeClass(req.status)}`}
          >
            {REQUEST_STATUS_LABEL[req.status]}
          </span>
        )}
        {req.status === 'failed' && req.kind !== 'playlist' && onRetry && (
          <Button
            size="icon"
            variant="outline"
            onClick={onRetry}
            disabled={retrying}
            aria-label="Retry"
            title="Retry"
          >
            <RotateCcw
              size={14}
              className={retrying ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
          </Button>
        )}
        {onDismiss && (
          <Button
            size="icon"
            variant="outline"
            onClick={onDismiss}
            disabled={dismissing}
            aria-label="Dismiss"
            title="Dismiss"
          >
            <X size={14} />
          </Button>
        )}
      </div>
    </div>
  )
}

export function RequestsPage() {
  const queryClient = useQueryClient()
  // Kept for the tab's session so Back from an artist or album page lands on
  // the same results instead of an empty search box.
  const [mode, setMode] = useState<SearchMode>(
    () => (sessionStorage.getItem(SEARCH_MODE_KEY) as SearchMode | null) ?? 'artists',
  )
  const [query, setQuery] = useState(() => sessionStorage.getItem(SEARCH_QUERY_KEY) ?? '')
  useEffect(() => {
    sessionStorage.setItem(SEARCH_MODE_KEY, mode)
    sessionStorage.setItem(SEARCH_QUERY_KEY, query)
  }, [mode, query])
  // A real debounce (useDeferredValue isn't one) -- each search fans out to
  // the music catalog, so firing per keystroke queued up work nobody
  // would ever see. Superseded requests are also aborted via `signal`.
  const deferredQuery = useDebouncedValue(query.trim(), 300)

  // Song search waits for a longer typing pause than the artist search
  // (Enter still searches immediately).
  const [trackQuery, setTrackQuery] = useState(() => sessionStorage.getItem(SEARCH_TRACK_KEY) ?? '')
  useEffect(() => {
    sessionStorage.setItem(SEARCH_TRACK_KEY, trackQuery)
  }, [trackQuery])
  const [submittedTrackQuery, setSubmittedTrackQuery] = useState('')
  const debouncedTrackQuery = useDebouncedValue(trackQuery.trim(), 900)
  useEffect(() => {
    if (debouncedTrackQuery.length >= 2) setSubmittedTrackQuery(debouncedTrackQuery)
  }, [debouncedTrackQuery])

  // Deep link from a missing-playlist-track entry (playlists.tsx's "Search &
  // Request" action) -- prefills and runs the track search immediately
  // instead of landing on an empty page.
  const [searchParams, setSearchParams] = useSearchParams()
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once against the initial URL only
  useEffect(() => {
    const q = searchParams.get('q')
    if (!q) return
    setMode('tracks')
    setTrackQuery(q)
    setSubmittedTrackQuery(q)
    setSearchParams({}, { replace: true })
  }, [])

  const { data: currentUser } = useQuery({ queryKey: ['currentUser'], queryFn: getCurrentUser })
  const { trusted } = useMe()

  const searchQuery = useQuery({
    queryKey: ['requests-search', deferredQuery],
    queryFn: ({ signal }) => searchRequestable(deferredQuery, signal),
    placeholderData: keepPreviousData,
    enabled: mode === 'artists' && deferredQuery.trim().length >= 2,
    staleTime: 30_000,
  })

  const trackSearchQuery = useQuery({
    queryKey: ['requests-search-tracks', submittedTrackQuery],
    queryFn: ({ signal }) => searchTracksRequestable(submittedTrackQuery, signal),
    enabled: mode === 'tracks' && submittedTrackQuery.trim().length >= 2,
    staleTime: 30_000,
  })

  function submitTrackSearch() {
    setSubmittedTrackQuery(trackQuery)
  }

  // Confirmed-in-library requests pile up over time and drown out the ones
  // that still need attention -- a tab switch (instead of sorting to the
  // bottom of one long list, or hiding them entirely) keeps the open-request
  // list scannable while still surfacing library confirmations as real,
  // visible history. Each tab is its own server-side filter + page (not a
  // client-side split of one shared page), so paging through Open Requests
  // walks every open request, not just whatever lands on a mixed page.
  const [myRequestsTab, setMyRequestsTab] = useState<'open' | 'in_library'>('open')
  const [myRequestsPage, setMyRequestsPage] = useState(0)

  function selectMyRequestsTab(tab: 'open' | 'in_library') {
    setMyRequestsTab(tab)
    setMyRequestsPage(0)
  }

  const myRequestsQuery = useQuery({
    queryKey: queryKeys.requests.mine(myRequestsTab, myRequestsPage),
    queryFn: () =>
      listMyRequests({
        limit: String(MY_REQUESTS_PAGE_SIZE),
        offset: String(myRequestsPage * MY_REQUESTS_PAGE_SIZE),
        libraryStatus: myRequestsTab,
      }),
    placeholderData: keepPreviousData,
    // Realtime events refresh this as each retried request finishes; the
    // poll is a fallback so the button can't get stuck spinning.
    refetchInterval: (query) => (query.state.data?.retryingFailed ? 10_000 : false),
  })
  const retryingFailed = myRequestsQuery.data?.retryingFailed === true

  const myRequests = myRequestsQuery.data?.items ?? []
  const myRequestsTotalPages = Math.max(
    1,
    Math.ceil((myRequestsQuery.data?.total ?? 0) / MY_REQUESTS_PAGE_SIZE),
  )

  const pendingQuery = useQuery({
    queryKey: queryKeys.requests.pending,
    queryFn: listPendingRequests,
    enabled: !!currentUser?.isAdmin,
  })

  // Where each search result stands: requested, waiting, or just arrived.
  const requestedState = useRequested()

  const submit = useMutation({
    mutationFn: createRequest,
    onSuccess: (result, variables) => {
      markRequested(queryClient, variables, result.status)
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(requestOutcomeMessage(result))
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  // Approving/rejecting removes the row from the pending queue the instant
  // the click happens (instead of waiting on the round trip + refetch) so
  // it's obvious the click registered; rolled back if the request fails.
  const approve = useMutation({
    mutationFn: ({
      id,
      confirmed,
      monitorOption,
    }: {
      id: number
      confirmed?: boolean
      monitorOption?: 'all' | 'new' | 'new_ask'
    }) => approveRequest(id, { confirmed, monitorOption }),
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.requests.pending })
      const previous = queryClient.getQueryData<PendingRequestRecord[]>(queryKeys.requests.pending)
      queryClient.setQueryData<PendingRequestRecord[]>(queryKeys.requests.pending, (old) =>
        (old ?? []).filter((r) => r.id !== id),
      )
      return { previous }
    },
    onSuccess: (result) => {
      toast.success(
        result.status === 'failed' ? "Approved, but the download couldn't start" : 'Approved',
      )
    },
    onError: (err, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.requests.pending, context.previous)
      toast.error(errMsg(err))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.all })
    },
  })

  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason?: string }) => rejectRequest(id, reason),
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.requests.pending })
      const previous = queryClient.getQueryData<PendingRequestRecord[]>(queryKeys.requests.pending)
      queryClient.setQueryData<PendingRequestRecord[]>(queryKeys.requests.pending, (old) =>
        (old ?? []).filter((r) => r.id !== id),
      )
      return { previous }
    },
    onSuccess: () => {
      toast.success('Request rejected')
    },
    onError: (err, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.requests.pending, context.previous)
      toast.error(errMsg(err))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.all })
    },
  })

  const retry = useMutation({
    mutationFn: retryRequest,
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(requestOutcomeMessage(result))
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  const retryFailed = useMutation({
    mutationFn: retryFailedRequests,
    onSuccess: ({ retrying }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(
        `Retrying ${retrying} failed request${retrying === 1 ? '' : 's'} -- this can take a few minutes`,
      )
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  // Optimistically drops the row from the current page's cache (not
  // backfilled from the next page -- a minor, acceptable gap vs. the cost of
  // re-paginating client-side) so the click feels instant; onSettled's
  // invalidate reconciles counts/pages with the server regardless.
  const dismissQueryKey = queryKeys.requests.mine(myRequestsTab, myRequestsPage)
  const dismiss = useMutation({
    mutationFn: dismissRequest,
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: dismissQueryKey })
      const previous = queryClient.getQueryData<{ items: RequestRecord[]; total: number }>(
        dismissQueryKey,
      )
      queryClient.setQueryData<{ items: RequestRecord[]; total: number }>(
        dismissQueryKey,
        (old) =>
          old && {
            items: old.items.filter((r) => r.id !== id),
            total: Math.max(0, old.total - 1),
          },
      )
      return { previous }
    },
    onError: (err, _id, context) => {
      if (context?.previous) queryClient.setQueryData(dismissQueryKey, context.previous)
      toast.error(errMsg(err))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
    },
  })

  const [showClearAllConfirm, setShowClearAllConfirm] = useState(false)
  const clearAll = useMutation({
    mutationFn: dismissAllInLibraryRequests,
    onSuccess: ({ count }) => {
      setMyRequestsPage(0)
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.mine() })
      toast.success(`Cleared ${count} items from Added to Library`)
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  // Open Requests has no bulk clear -- each one is still in-flight, so
  // dismissing it (hiding it from this list, see dismissRequest's comment)
  // is individual-only and gated by its own confirmation. Added to Library
  // rows are already-fulfilled history, so their dismiss is instant, same as
  // clearing a single notification.
  const [confirmDismissId, setConfirmDismissId] = useState<number | null>(null)
  const requestToDismiss = myRequests.find((r) => r.id === confirmDismissId) ?? null

  const [rejectingId, setRejectingId] = useState<number | null>(null)
  const [approvingDiscography, setApprovingDiscography] = useState<PendingRequestRecord | null>(
    null,
  )
  const [rejectReason, setRejectReason] = useState('')

  function confirmReject(id: number) {
    reject.mutate({ id, reason: rejectReason.trim() || undefined })
    setRejectingId(null)
    setRejectReason('')
  }

  // Which bulk action (if any) is currently running -- approve/rejectAllPending
  // share this instead of each having their own flag so only the button
  // actually doing work shows the spinner+counter; the other stays a plain
  // disabled button instead of parroting the same progress.
  const [bulkAction, setBulkAction] = useState<'approve' | 'reject' | null>(null)
  const bulkActing = bulkAction !== null
  // Each request in a bulk run is looked up and queued one at a time --
  // "Approve All" on a full
  // queue could otherwise sit on a disabled, unchanging button for minutes
  // with zero indication it was still working rather than stuck/ignored.
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)
  const [showApproveAllConfirm, setShowApproveAllConfirm] = useState(false)
  const [showRejectAllConfirm, setShowRejectAllConfirm] = useState(false)

  // No bulk endpoint exists for requests (unlike recommendations/bulk) -- the
  // pending queue is admin-reviewed one at a time by design, so this just
  // drives approve/rejectRequest sequentially and reports one summary toast
  // instead of firing the per-row mutations' individual success toasts.
  // Discographies and follows are left out: each gets its own confirm.
  const bulkApprovable = (pendingQuery.data ?? []).filter((r) => r.kind !== 'artist')
  async function handleApproveAllPending() {
    const ids = bulkApprovable.map((r) => r.id)
    if (ids.length === 0) return
    setBulkAction('approve')
    setBulkProgress({ done: 0, total: ids.length })
    let succeeded = 0
    for (const id of ids) {
      try {
        await approveRequest(id)
        succeeded++
      } catch {
        // counted via succeeded < ids.length below
      } finally {
        setBulkProgress((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev))
      }
    }
    setBulkAction(null)
    setBulkProgress(null)
    queryClient.invalidateQueries({ queryKey: queryKeys.requests.all })
    if (succeeded === ids.length) {
      toast.success(`Approved ${succeeded} request${succeeded === 1 ? '' : 's'}`)
    } else {
      toast.error(`Approved ${succeeded} of ${ids.length} requests - some failed`)
    }
  }

  async function handleRejectAllPending() {
    const ids = (pendingQuery.data ?? []).map((r) => r.id)
    if (ids.length === 0) return
    setBulkAction('reject')
    setBulkProgress({ done: 0, total: ids.length })
    let succeeded = 0
    for (const id of ids) {
      try {
        await rejectRequest(id)
        succeeded++
      } catch {
        // counted via succeeded < ids.length below
      } finally {
        setBulkProgress((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev))
      }
    }
    setBulkAction(null)
    setBulkProgress(null)
    queryClient.invalidateQueries({ queryKey: queryKeys.requests.all })
    if (succeeded === ids.length) {
      toast.success(`Request rejected (${succeeded})`)
    } else {
      toast.error(`Rejected ${succeeded} of ${ids.length} requests - some failed`)
    }
  }

  function requestAlbum(album: RequestSearchAlbum) {
    submit.mutate({
      kind: 'album',
      albumId: album.albumId,
      artistId: album.artistId,
      artistName: album.artistName,
      albumTitle: album.albumTitle,
      coverUrl: album.coverUrl,
    })
  }

  // A song: the downloader fetches the album it first appeared on (or the single).
  function requestSong(track: RequestSearchTrack) {
    submit.mutate({
      kind: 'track',
      artistName: track.artistName,
      trackTitle: track.trackName,
      isrc: track.isrc,
      durationMs: track.durationMs,
      coverUrl: track.coverUrl,
      albumId: undefined,
      // shown in Your Requests until it's downloaded
      albumTitle: track.albumTitle,
    })
  }

  // What the button that was just clicked asked for.
  const keyOf = (v?: { albumId?: string; trackTitle?: string; artistName?: string } | null) =>
    v?.albumId ?? (v?.trackTitle ? `${v.artistName}::${v.trackTitle}` : undefined)

  const showResults = mode === 'artists' && deferredQuery.trim().length >= 2
  const isPending = query.trim() !== deferredQuery || searchQuery.isFetching
  const albums = searchQuery.data?.albums ?? []
  const artists = searchQuery.data?.artists ?? []

  // The open section lives in the URL, so Back and links land on it.
  const isAdmin = !!currentUser?.isAdmin
  const queue = useDownloadQueue().data
  const navItems: RequestsNavItem[] = [
    { id: 'search', label: 'Search', short: 'Search', icon: SearchIcon },
    {
      id: 'queue',
      label: 'Queue',
      short: 'Queue',
      icon: Download,
      count: queue?.counts.progress,
    },
    ...(isAdmin
      ? [
          {
            id: 'approvals' as const,
            label: 'Approvals',
            short: 'Approve',
            icon: Check,
            count: pendingQuery.data?.length,
          },
        ]
      : []),
    { id: 'mine', label: 'My Requests', short: 'Mine', icon: Inbox },
  ]
  const tab = navItems.find((i) => i.id === searchParams.get('tab'))?.id ?? 'search'
  function selectTab(next: RequestsTab) {
    setSearchParams(next === 'search' ? {} : { tab: next }, { replace: true })
    window.scrollTo({ top: 0 })
  }

  const showTrackResults = mode === 'tracks' && submittedTrackQuery.trim().length >= 2
  const isTrackPending = trackSearchQuery.isFetching
  const tracks = trackSearchQuery.data?.tracks ?? []

  return (
    <div className="max-w-6xl mx-auto px-4 md:px-6 py-6 space-y-4 md:space-y-6">
      <div>
        <h1 className="text-2xl font-display tracking-wide text-text mb-1">Requests</h1>
        <p className="text-sm text-muted">{TAB_HINT[tab]}</p>
      </div>
      <div className="space-y-6 md:grid md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8 md:space-y-0">
        <RequestsNav items={navItems} active={tab} onChange={selectTab} />
        <div
          className={`min-w-0 max-w-3xl space-y-6 ${tab !== 'queue' && queue?.items.length ? 'pb-16 md:pb-0' : ''}`}
        >
          {tab === 'approvals' && (pendingQuery.data?.length ?? 0) === 0 && (
            <p className="text-sm text-muted">
              {pendingQuery.isLoading ? 'Loading...' : 'Nothing is waiting for approval.'}
            </p>
          )}

          {tab === 'approvals' && (pendingQuery.data?.length ?? 0) > 0 && (
            <Card>
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h2 className="text-sm font-semibold text-text">
                    Pending Approval ({pendingQuery.data?.length})
                  </h2>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-approve border-approve/40 hover:bg-approve/10"
                      onClick={() => setShowApproveAllConfirm(true)}
                      disabled={
                        bulkApprovable.length === 0 ||
                        bulkActing ||
                        approve.isPending ||
                        reject.isPending
                      }
                      title={
                        bulkApprovable.length === 0
                          ? 'Discographies and follows are approved one at a time'
                          : undefined
                      }
                    >
                      {bulkAction === 'approve' && bulkProgress ? (
                        <>
                          <Loader2 size={14} className="animate-spin" />
                          {bulkProgress.done}/{bulkProgress.total}
                        </>
                      ) : (
                        'Approve All'
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-reject border-reject/40 hover:bg-reject/10"
                      onClick={() => setShowRejectAllConfirm(true)}
                      disabled={bulkActing || approve.isPending || reject.isPending}
                    >
                      {bulkAction === 'reject' && bulkProgress ? (
                        <>
                          <Loader2 size={14} className="animate-spin" />
                          {bulkProgress.done}/{bulkProgress.total}
                        </>
                      ) : (
                        'Reject All'
                      )}
                    </Button>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {pendingQuery.data?.map((req: PendingRequestRecord) => (
                    <div key={req.id} className="rounded-lg border border-border p-3 space-y-2">
                      <div className="flex items-center gap-3">
                        <RequestThumb req={req} />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-text truncate">
                            {requestTitle(req)}
                          </p>
                          <p className="text-xs text-muted truncate">{requestSubtitle(req)}</p>
                          <p className="text-xs text-muted truncate">
                            Requested by {req.requestedByUsername}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-reject border-reject/40 hover:bg-reject/10 hover:text-reject"
                          onClick={() =>
                            setRejectingId((current) => (current === req.id ? null : req.id))
                          }
                          disabled={bulkActing || approve.isPending || reject.isPending}
                          aria-label={`Reject request for ${requestTitle(req)}`}
                        >
                          {reject.isPending && reject.variables?.id === req.id ? (
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                          ) : (
                            <X size={14} aria-hidden="true" />
                          )}
                          Reject
                        </Button>
                        <Button
                          size="sm"
                          onClick={() =>
                            req.kind === 'artist'
                              ? setApprovingDiscography(req)
                              : approve.mutate({ id: req.id })
                          }
                          disabled={bulkActing || approve.isPending || reject.isPending}
                          aria-label={`Approve request for ${requestTitle(req)}`}
                          title={
                            req.kind === 'playlist'
                              ? 'Download its missing songs now and whenever it syncs'
                              : 'Approve and start downloading'
                          }
                        >
                          {approve.isPending && approve.variables?.id === req.id ? (
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                          ) : (
                            <Check size={14} aria-hidden="true" />
                          )}
                          Approve
                        </Button>
                      </div>
                      {rejectingId === req.id && (
                        <div className="flex items-center gap-2 pl-[3.75rem]">
                          <input
                            type="text"
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') confirmReject(req.id)
                              if (e.key === 'Escape') setRejectingId(null)
                            }}
                            placeholder="Reason (optional)"
                            className="flex-1 min-w-0 px-2 py-1 text-xs bg-bg border border-border rounded text-text placeholder:text-muted focus:outline-none focus:border-accent"
                          />
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => confirmReject(req.id)}
                            disabled={reject.isPending}
                          >
                            Confirm Reject
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {tab === 'search' && (
            <>
              <Segmented
                label="Search for"
                options={[
                  { value: 'artists' as const, label: 'Artists & Albums' },
                  { value: 'tracks' as const, label: 'Songs' },
                ]}
                value={mode}
                onChange={setMode}
              />

              {mode === 'artists' ? (
                <div className="relative">
                  <SearchIcon
                    size={16}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
                  />
                  <input
                    type="search"
                    placeholder="Search artists and albums..."
                    aria-label="Search artists and albums"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    className="w-full pl-9 pr-4 py-2.5 bg-surface border border-border rounded-lg text-text placeholder:text-muted text-sm focus:outline-none focus:border-accent transition-colors"
                  />
                </div>
              ) : (
                <div className="relative flex gap-2">
                  <div className="relative flex-1">
                    <SearchIcon
                      size={16}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
                    />
                    <input
                      type="search"
                      placeholder="Search for a song title..."
                      aria-label="Search songs"
                      value={trackQuery}
                      onChange={(e) => setTrackQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') submitTrackSearch()
                      }}
                      className="w-full pl-9 pr-4 py-2.5 bg-surface border border-border rounded-lg text-text placeholder:text-muted text-sm focus:outline-none focus:border-accent transition-colors"
                    />
                  </div>
                </div>
              )}

              {mode === 'artists' && !showResults && (
                <p className="text-sm text-muted text-center pt-4">
                  Type at least 2 characters to search
                </p>
              )}

              {mode === 'tracks' && !showTrackResults && (
                <p className="text-sm text-muted text-center pt-4">
                  Type at least 2 characters to search
                </p>
              )}

              {showResults && isPending && (
                <div className="grid gap-2">
                  {['req-skeleton-1', 'req-skeleton-2'].map((key) => (
                    <div
                      key={key}
                      className="bg-surface border border-border rounded-lg p-3 h-16 animate-pulse"
                    />
                  ))}
                </div>
              )}

              {showResults && !isPending && searchQuery.isError && (
                <p className="text-sm text-reject text-center pt-4">Search failed - try again</p>
              )}

              {showResults && !isPending && albums.length === 0 && artists.length === 0 && (
                <p className="text-sm text-muted text-center pt-4">No matches found</p>
              )}

              {showResults && !isPending && albums.length > 0 && (
                <div className="space-y-2">
                  <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
                    Albums
                  </h2>
                  {albums.map((album) => {
                    const state = requestedState({ kind: 'album', albumId: album.albumId })
                    const submitting = submit.isPending && keyOf(submit.variables) === album.albumId
                    return (
                      <div
                        key={album.albumId}
                        className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface"
                      >
                        <Link
                          to={`/requests/album/${album.albumId}`}
                          className="flex items-center gap-3 flex-1 min-w-0"
                        >
                          <CoverThumb
                            coverUrl={album.coverUrl}
                            releaseGroupMbid={null}
                            shape="square"
                            placeholderIcon={Disc3}
                          />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-text truncate hover:underline">
                              {album.albumTitle}
                            </p>
                            <p className="text-xs text-muted truncate">
                              {album.artistName}
                              {album.releaseKind !== 'album'
                                ? ` · ${RELEASE_KIND_LABEL[album.releaseKind]}`
                                : ''}
                              {album.releaseDate ? ` · ${album.releaseDate.slice(0, 4)}` : ''}
                            </p>
                          </div>
                        </Link>
                        {album.alreadyOwned ? (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve whitespace-nowrap">
                            In Library
                          </span>
                        ) : state && !submitting ? (
                          <RequestedBadge state={state} />
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => requestAlbum(album)}
                            disabled={submitting}
                            aria-label="Request"
                            title={trusted ? 'Download this album' : 'Ask an admin for this album'}
                            className="shrink-0"
                          >
                            {submitting ? (
                              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                            ) : (
                              <>
                                <Plus size={14} aria-hidden="true" />
                                Request
                              </>
                            )}
                          </Button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {showResults && !isPending && artists.length > 0 && (
                <div className="space-y-2">
                  <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
                    Artists
                  </h2>
                  {artists.map((artist) => (
                    <Link
                      key={artist.artistId}
                      to={`/requests/artist/${artist.artistId}`}
                      className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface hover:border-accent/40 transition-colors"
                    >
                      <CoverThumb
                        coverUrl={artist.coverUrl}
                        releaseGroupMbid={null}
                        shape="circle"
                        placeholderIcon={UserIcon}
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-text truncate">
                          {artist.artistName}
                        </p>
                        {artist.genres.length > 0 && (
                          <p className="text-xs text-muted truncate">
                            {artist.genres.slice(0, 3).join(', ')}
                          </p>
                        )}
                      </div>
                    </Link>
                  ))}
                </div>
              )}

              {showTrackResults && isTrackPending && (
                <div className="grid gap-2">
                  {['track-skeleton-1', 'track-skeleton-2'].map((key) => (
                    <div
                      key={key}
                      className="bg-surface border border-border rounded-lg p-3 h-16 animate-pulse"
                    />
                  ))}
                </div>
              )}

              {showTrackResults && !isTrackPending && trackSearchQuery.isError && (
                <p className="text-sm text-reject text-center pt-4">Search failed - try again</p>
              )}

              {showTrackResults &&
                !isTrackPending &&
                !trackSearchQuery.isError &&
                tracks.length === 0 && (
                  <p className="text-sm text-muted text-center pt-4">No matches found</p>
                )}

              {showTrackResults && !isTrackPending && tracks.length > 0 && (
                <div className="space-y-2">
                  {tracks.map((track) => {
                    const key = `${track.artistName}::${track.trackName}`
                    const state = requestedState({
                      kind: 'track',
                      artistName: track.artistName,
                      trackTitle: track.trackName,
                    })
                    const submitting = submit.isPending && keyOf(submit.variables) === key
                    return (
                      <div
                        key={track.trackId}
                        className="flex items-center gap-3 p-3 rounded-lg border border-border bg-surface"
                      >
                        <div className="flex items-center gap-3 flex-1 min-w-0">
                          <CoverThumb
                            coverUrl={track.coverUrl}
                            releaseGroupMbid={null}
                            shape="square"
                            placeholderIcon={Music}
                          />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-text truncate">
                              {track.trackName}
                            </p>
                            <p className="text-xs text-muted truncate">
                              {track.artistName}
                              {track.releaseDate ? ` · ${track.releaseDate.slice(0, 4)}` : ''}
                            </p>
                          </div>
                        </div>
                        {track.inLibrary ? (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-approve/15 text-approve whitespace-nowrap">
                            In Library
                          </span>
                        ) : state && !submitting ? (
                          <RequestedBadge state={state} />
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => requestSong(track)}
                            disabled={submitting}
                            aria-label="Request"
                            title={
                              trusted
                                ? 'Download the album this song first appeared on (or the single)'
                                : 'Ask an admin for this song'
                            }
                            className="shrink-0"
                          >
                            {submitting ? (
                              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                            ) : (
                              <>
                                <Plus size={14} aria-hidden="true" />
                                Request
                              </>
                            )}
                          </Button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}

          {tab === 'queue' && (
            <>
              {isAdmin && <StrandedHandover />}
              <ActivitySection isAdmin={isAdmin} />
            </>
          )}

          {tab === 'mine' && (
            <>
              <div className="space-y-2">
                <h2 className="text-sm font-semibold text-text">Your Requests</h2>
                <div className="flex items-center justify-between gap-2">
                  <Segmented
                    label="Your requests"
                    options={[
                      { value: 'open' as const, label: 'Open Requests' },
                      { value: 'in_library' as const, label: 'Added to Library' },
                    ]}
                    value={myRequestsTab}
                    onChange={selectMyRequestsTab}
                  />
                  {myRequestsTab === 'open' &&
                    ((myRequestsQuery.data?.failedCount ?? 0) > 0 || retryingFailed) && (
                      // Icon + failed count on phones so it stays on the tabs' row
                      // instead of wrapping onto a line of its own; full label from sm up.
                      <Button
                        size="sm"
                        variant="outline"
                        className="shrink-0"
                        onClick={() => retryFailed.mutate()}
                        disabled={retryFailed.isPending || retryingFailed}
                        aria-label={
                          retryingFailed
                            ? 'Retrying failed requests'
                            : `Retry ${myRequestsQuery.data?.failedCount ?? 0} failed`
                        }
                        title={
                          retryingFailed ? 'Retrying failed requests...' : 'Retry failed requests'
                        }
                      >
                        {retryFailed.isPending || retryingFailed ? (
                          <>
                            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                            <span className="hidden sm:inline">Retrying...</span>
                          </>
                        ) : (
                          <>
                            <RotateCcw size={14} aria-hidden="true" />
                            <span className="hidden sm:inline">Retry Failed</span>
                            <span className="sm:hidden tabular-nums">
                              Retry {myRequestsQuery.data?.failedCount}
                            </span>
                          </>
                        )}
                      </Button>
                    )}
                  {myRequestsTab === 'in_library' && (myRequestsQuery.data?.total ?? 0) > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0 text-reject border-reject/40 hover:bg-reject/10"
                      onClick={() => setShowClearAllConfirm(true)}
                      disabled={clearAll.isPending}
                    >
                      {clearAll.isPending ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        'Clear All'
                      )}
                    </Button>
                  )}
                </div>
                {myRequests.length === 0 && (
                  <p className="text-sm text-muted">
                    {myRequestsTab === 'open'
                      ? "You don't have any open requests."
                      : "Nothing you've requested has arrived in your library yet."}
                  </p>
                )}
                {myRequests.map((req) => (
                  <RequestRow
                    key={req.id}
                    req={req}
                    admin={!!currentUser?.isAdmin}
                    onRetry={() => retry.mutate(req.id)}
                    retrying={retry.isPending && retry.variables === req.id}
                    onDismiss={
                      myRequestsTab === 'open'
                        ? () => setConfirmDismissId(req.id)
                        : () => dismiss.mutate(req.id)
                    }
                    dismissing={dismiss.isPending && dismiss.variables === req.id}
                  />
                ))}
              </div>

              <PagerBar
                page={myRequestsPage}
                totalPages={myRequestsTotalPages}
                onPageChange={setMyRequestsPage}
              />
            </>
          )}
        </div>
      </div>

      {tab !== 'queue' && (
        <NowDownloadingBar
          items={queue?.items ?? []}
          total={queue?.counts.progress ?? 0}
          onOpen={() => selectTab('queue')}
        />
      )}

      {showApproveAllConfirm && (
        <ConfirmDialog
          title="Approve All Pending Requests?"
          message={`This approves ${bulkApprovable.length} pending request${bulkApprovable.length === 1 ? '' : 's'} and starts downloading.${
            bulkApprovable.length < (pendingQuery.data?.length ?? 0)
              ? ' Discographies and follows are left for you to approve one at a time.'
              : ''
          }`}
          confirmLabel="Approve All"
          destructive={false}
          onConfirm={() => {
            setShowApproveAllConfirm(false)
            handleApproveAllPending()
          }}
          onCancel={() => setShowApproveAllConfirm(false)}
        />
      )}
      {showRejectAllConfirm && (
        <ConfirmDialog
          title="Reject All Pending Requests?"
          message={`This rejects all ${pendingQuery.data?.length ?? 0} pending requests. This cannot be undone in bulk.`}
          confirmLabel="Reject All"
          onConfirm={() => {
            setShowRejectAllConfirm(false)
            handleRejectAllPending()
          }}
          onCancel={() => setShowRejectAllConfirm(false)}
        />
      )}
      {showClearAllConfirm && (
        <ConfirmDialog
          title="Clear All From Added to Library?"
          message={`This removes all ${myRequestsQuery.data?.total ?? 0} items from this list. This cannot be undone.`}
          confirmLabel="Clear All"
          onConfirm={() => {
            setShowClearAllConfirm(false)
            clearAll.mutate()
          }}
          onCancel={() => setShowClearAllConfirm(false)}
        />
      )}
      {requestToDismiss && (
        <ConfirmDialog
          title={`Dismiss "${requestTitle(requestToDismiss)}"?`}
          message={
            !hasDispatchedTarget(requestToDismiss)
              ? 'This removes it from your Open Requests list.'
              : "This stops anything still waiting to download. What's already in the library stays."
          }
          confirmLabel="Dismiss"
          onConfirm={() => {
            dismiss.mutate(requestToDismiss.id)
            setConfirmDismissId(null)
          }}
          onCancel={() => setConfirmDismissId(null)}
        />
      )}
      {approvingDiscography && (
        <DiscographyDialog
          artistId={approvingDiscography.catalogArtistId || approvingDiscography.artistMbid}
          artistName={approvingDiscography.artistName}
          initialScope={approvingDiscography.monitorOption ?? 'all'}
          mode="approve"
          startsNow
          requesterName={approvingDiscography.requestedByUsername}
          onConfirm={(scope) => {
            approve.mutate({ id: approvingDiscography.id, confirmed: true, monitorOption: scope })
            setApprovingDiscography(null)
          }}
          onCancel={() => setApprovingDiscography(null)}
        />
      )}
    </div>
  )
}
