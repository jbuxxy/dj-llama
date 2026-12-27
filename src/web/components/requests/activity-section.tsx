import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Disc3,
  Loader2,
  Music,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import {
  type ActivityBucket,
  type ActivityItem,
  cancelDownloadApi,
  getRequestActivity,
  retryDownloadApi,
  type SourceHealthInfo,
} from '../../lib/api'
import { formatRelativeTime } from '../../lib/format-time'
import { Button } from '../ui/button'
import { ManualSearchDialog } from './manual-search-dialog'

// The built-in downloader's view on the Requests page: four status tiles
// (each a filter), a banner when a source needs a person, and rows that say
// in plain words what's happening, what went wrong and what happens next --
// so nothing sits on a silent "Sent" that never moves.

const BUCKETS: Array<{
  value: ActivityBucket
  label: string
  hint: string
  Icon: typeof Clock
  tone: string
}> = [
  {
    value: 'progress',
    label: 'In Progress',
    hint: 'Searching, downloading or importing',
    Icon: Loader2,
    tone: 'text-info',
  },
  {
    value: 'attention',
    label: 'Needs Attention',
    hint: 'Keeps failing, or something needs you',
    Icon: AlertTriangle,
    tone: 'text-reject',
  },
  {
    value: 'waiting',
    label: 'Waiting',
    hint: 'Not available yet; checked again automatically',
    Icon: Clock,
    tone: 'text-warning',
  },
  {
    value: 'done',
    label: 'Done',
    hint: 'In your library',
    Icon: CheckCircle2,
    tone: 'text-approve',
  },
]

const SOURCE_NAMES: Record<string, string> = {
  deezer: 'Deezer',
  soulseek: 'Soulseek',
  youtube: 'YouTube',
  usenet: 'Usenet',
}
const TIER_NAMES: Record<string, string> = {
  standard: 'Standard',
  high: 'High',
  lossless: 'Lossless',
  hires: 'Hi-Res',
}

const PAGE = 20

/** The running queue; shared by the Queue tab, its badge and the phone bar. */
export function useDownloadQueue(limit = PAGE) {
  return useQuery({
    queryKey: ['request-activity', 'progress', limit],
    queryFn: () => getRequestActivity('progress', limit),
    refetchInterval: (q) => (q.state.data?.counts.progress ? 3_000 : 10_000),
  })
}

export function ActivitySection({ isAdmin }: { isAdmin: boolean }) {
  const [bucket, setBucket] = useState<ActivityBucket>('progress')
  const [userPicked, setUserPicked] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ['request-activity', bucket, limit],
    queryFn: () => getRequestActivity(bucket, limit),
    refetchInterval: bucket === 'progress' ? 3_000 : 20_000,
  })

  const counts = data?.counts

  // Open on the most useful tab: what's running, else what needs you, else
  // what finished -- never an empty "In Progress" when there's history.
  // Only until the user picks a tab themselves.
  useEffect(() => {
    if (userPicked || !counts) return
    const best: ActivityBucket =
      counts.progress > 0
        ? 'progress'
        : counts.attention > 0
          ? 'attention'
          : counts.done > 0
            ? 'done'
            : 'waiting'
    if (best !== bucket) setBucket(best)
  }, [counts, userPicked, bucket])
  const items = data?.items ?? []
  const running = bucket === 'progress' ? items.filter((i) => i.status !== 'queued') : items
  const upNext = bucket === 'progress' ? items.filter((i) => i.status === 'queued') : []

  async function act(fn: () => Promise<void>, ok: string) {
    try {
      await fn()
      toast.success(ok)
      await qc.invalidateQueries({ queryKey: ['request-activity'] })
    } catch {
      toast.error('That did not work')
    }
  }

  const list = (rows: ActivityItem[]) => (
    <ul className="divide-y divide-border">
      {rows.map((item) => (
        <ActivityRow
          key={item.id}
          item={item}
          isAdmin={isAdmin}
          onChanged={() => qc.invalidateQueries({ queryKey: ['request-activity'] })}
          onRetry={() => act(() => retryDownloadApi(item.id), 'Trying again now')}
          onCancel={() => act(() => cancelDownloadApi(item.id), 'Stopped')}
        />
      ))}
    </ul>
  )

  return (
    <section className="space-y-3" aria-labelledby="activity-heading">
      <div className="flex items-baseline justify-between">
        <h2 id="activity-heading" className="text-sm font-semibold text-text">
          Downloads
        </h2>
        <p className="text-xs text-muted">
          {isAdmin
            ? 'Missing playlist songs are fetched automatically'
            : 'For your requests and playlists'}
        </p>
      </div>

      <div
        className="grid grid-cols-2 sm:grid-cols-4 gap-2"
        role="tablist"
        aria-label="Download status"
      >
        {BUCKETS.map((b) => {
          const n = counts?.[b.value] ?? 0
          const selected = bucket === b.value
          return (
            <button
              key={b.value}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setUserPicked(true)
                setBucket(b.value)
                setLimit(PAGE)
              }}
              className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${
                selected
                  ? 'border-accent bg-accent/5'
                  : 'border-border bg-surface hover:border-muted'
              }`}
              title={b.hint}
            >
              <span className="flex items-center gap-1.5 text-xs text-muted">
                <b.Icon
                  size={13}
                  className={`${n > 0 ? b.tone : ''} ${b.value === 'progress' && n > 0 ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {b.label}
              </span>
              <span
                className={`block text-xl font-semibold tabular-nums ${
                  b.value === 'attention' && n > 0 ? 'text-reject' : 'text-text'
                }`}
              >
                {n}
              </span>
            </button>
          )
        })}
      </div>

      {isAdmin && <SourceBanner health={data?.sourceHealth ?? {}} />}

      <div role="tabpanel" className="rounded-lg border border-border bg-surface">
        {isLoading ? (
          <p className="p-4 text-sm text-muted">Loading...</p>
        ) : items.length === 0 ? (
          <p className="p-4 text-sm text-muted">{EMPTY[bucket]}</p>
        ) : (
          <>
            {running.length > 0 && list(running)}
            {upNext.length > 0 && (
              <>
                <h3
                  className={`px-3 pt-3 text-xs font-semibold uppercase tracking-wide text-muted ${running.length > 0 ? 'border-t border-border' : ''}`}
                >
                  Up Next ({(counts?.progress ?? items.length) - running.length})
                </h3>
                {list(upNext)}
              </>
            )}
          </>
        )}
      </div>
      {(counts?.[bucket] ?? 0) > limit && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
            Show More
          </Button>
        </div>
      )}
    </section>
  )
}

const EMPTY: Record<ActivityBucket, string> = {
  progress: 'Nothing downloading right now.',
  attention: 'Nothing needs your attention.',
  waiting: 'Nothing waiting.',
  done: 'Nothing finished yet.',
}

function SourceBanner({ health }: { health: Record<string, SourceHealthInfo> }) {
  const problems = Object.entries(health).filter(
    ([, h]) => h.needsAttention || (h.sidelinedUntil && Date.parse(h.sidelinedUntil) > Date.now()),
  )
  if (problems.length === 0) return null
  return (
    <div
      className="rounded-lg border border-warning/40 bg-warning/8 p-3 text-sm space-y-1"
      role="status"
    >
      {problems.map(([id, h]) => (
        <p key={id} className="text-text">
          <AlertTriangle
            size={14}
            className="inline -mt-0.5 mr-1 text-warning"
            aria-hidden="true"
          />
          <span className="font-medium">{SOURCE_NAMES[id] ?? id}</span>{' '}
          {h.needsAttention
            ? id === 'deezer'
              ? 'can’t log in — its ARL token has probably expired.'
              : 'is refusing access — check its settings.'
            : h.botCheck
              ? `is asking for a bot check, so its downloads are paused — trying again ${formatRelativeTime(h.sidelinedUntil ?? null)}.`
              : `isn’t responding, so it’s skipped for now — trying it again ${formatRelativeTime(h.sidelinedUntil ?? null)}.`}{' '}
          {h.needsAttention && (
            <Link to="/settings?tab=downloader" className="text-accent underline">
              Fix in Settings
            </Link>
          )}
          {!h.needsAttention && (
            <span className="text-muted">Other sources are still being used.</span>
          )}
        </p>
      ))}
    </div>
  )
}

/** One-line headline + supporting detail, in plain words. */
export function describe(item: ActivityItem): { headline: string; details: string[] } {
  const source = item.source ? (SOURCE_NAMES[item.source] ?? item.source) : null
  const tier = item.qualityTier ? TIER_NAMES[item.qualityTier] : null
  const details: string[] = []
  if (item.triedCount > 0) {
    details.push(
      `${item.triedCount} ${item.triedCount === 1 ? 'copy was' : 'copies were'} rejected (corrupt, wrong song or outside your quality range) and won’t be tried again.`,
    )
  }
  if (item.childCount > 0) {
    details.push(
      `${item.childCount} ${item.childCount === 1 ? 'song wasn’t' : 'songs weren’t'} on the copy found, so ${item.childCount === 1 ? 'it’s' : 'they’re'} being fetched separately.`,
    )
  }
  if (item.attempts > 1 && item.status !== 'imported')
    details.push(`Tried ${item.attempts} times so far.`)

  switch (item.status) {
    case 'queued': {
      const pick = (item.catalog as { manualPick?: { source: string; viaLink?: boolean } } | null)
        ?.manualPick
      if (!pick) return { headline: 'Waiting for a free download slot', details }
      const from = SOURCE_NAMES[pick.source] ?? pick.source
      return {
        headline: pick.viaLink
          ? `Up next from your ${from} link`
          : `Up next: the ${from} copy you picked`,
        details,
      }
    }
    case 'searching':
      return { headline: 'Looking for the best copy', details }
    case 'downloading':
      return {
        headline: `Downloading from ${source ?? 'a source'}${item.progress != null ? ` · ${item.progress}%` : ''}`,
        details,
      }
    case 'importing':
      return { headline: 'Checking, tagging and filing the files', details }
    case 'imported': {
      const n = item.files?.length ?? 0
      return {
        headline:
          n === 0
            ? 'Already in your library'
            : `Added ${n} ${n === 1 ? 'song' : 'songs'}${tier ? ` · ${tier}` : ''}${source ? ` · via ${source}` : ''}`,
        details,
      }
    }
    case 'not_found': {
      if (item.error?.includes('fetching the single'))
        return { headline: 'Album not available — getting the single instead', details }
      // After a few tries it's on the weekly recheck: point at the way forward.
      if (item.attempts >= 4)
        details.push(
          'Not found on any source yet. Know where it is? Use 🔍 to search by hand or paste a link.',
        )
      return {
        headline: `Not available yet — checking again ${formatRelativeTime(item.nextAttemptAt, 'later')}`,
        details,
      }
    }
    default: {
      if (item.error === 'Cancelled') return { headline: 'Stopped', details }
      const why = plainError(item.error)
      return {
        headline: `${why}${item.nextAttemptAt ? ` — trying again ${formatRelativeTime(item.nextAttemptAt)}` : ''}`,
        details:
          item.error && why !== item.error ? [...details, `Details: ${item.error}`] : details,
      }
    }
  }
}

function plainError(error: string | null): string {
  if (!error) return 'Failed'
  if (error.startsWith('Paused:')) return 'Paused: the disk is almost full'
  if (error.startsWith('Search failed')) return 'A source didn’t respond'
  if (/stalled|timed out/i.test(error)) return 'The download stalled'
  if (/corrupt|truncated/i.test(error)) return 'The file was corrupt'
  if (/length .* doesn't match/i.test(error)) return 'Found a different version of the song'
  if (/made from a lossy file/i.test(error)) return 'The “lossless” copy was a disguised MP3'
  if (/quality/i.test(error)) return 'Only lower quality was available'
  return 'Download failed'
}

function ActivityRow({
  item,
  isAdmin,
  onChanged,
  onRetry,
  onCancel,
}: {
  item: ActivityItem
  isAdmin: boolean
  onChanged: () => void
  onRetry: () => void
  onCancel: () => void
}) {
  const [open, setOpen] = useState(false)
  const [searching, setSearching] = useState(false)
  const { headline, details } = describe(item)
  const active = ['queued', 'searching', 'downloading', 'importing'].includes(item.status)
  const retryable =
    (item.status === 'failed' || item.status === 'not_found') && item.error !== 'Cancelled'
  const upgradeFrom = (item.catalog as { upgradeFromTier?: string } | null)?.upgradeFromTier
  const why = item.replacesPath
    ? `upgrade from ${TIER_NAMES[upgradeFrom ?? ''] ?? 'a lower quality'}`
    : item.kind === 'album' && item.wantedTrackTitle
      ? `for “${item.wantedTrackTitle}”${item.playlistName ? ` in ${item.playlistName}` : ''}`
      : item.playlistName
        ? `missing from ${item.playlistName}`
        : item.requestId || item.requestedByUserId
          ? 'requested'
          : null

  return (
    <li className="p-3">
      <div className="flex items-start gap-3">
        <Cover url={item.coverUrl} kind={item.kind} />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-text truncate">
            {item.title}
            <span className="ml-2 text-[11px] uppercase tracking-wide text-muted">
              {item.kind === 'album' ? 'Album' : 'Song'}
            </span>
          </p>
          <p className="text-xs text-muted truncate">
            {item.artistName}
            {why ? ` · ${why}` : ''}
          </p>
          <p
            className={`text-xs mt-1 ${item.status === 'failed' && item.error !== 'Cancelled' ? 'text-reject' : 'text-text'}`}
          >
            {headline}
          </p>
          {item.status === 'downloading' && item.progress != null && (
            <div className="mt-1.5 h-1.5 rounded-full bg-border overflow-hidden" aria-hidden="true">
              <div
                className="h-full bg-accent transition-all"
                style={{ width: `${item.progress}%` }}
              />
            </div>
          )}
          {details.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              className="mt-1 text-xs text-muted hover:text-text inline-flex items-center gap-1"
              aria-expanded={open}
            >
              What happened
              <ChevronDown size={12} className={open ? 'rotate-180' : ''} aria-hidden="true" />
            </button>
          )}
          {open && (
            <ul className="mt-1 space-y-0.5 text-xs text-muted list-disc pl-4">
              {details.map((d) => (
                <li key={d} className="break-words">
                  {d}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isAdmin && (item.status === 'failed' || item.status === 'not_found') && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSearching(true)}
              title="Search for it yourself"
              aria-label="Search for it yourself"
            >
              <Search size={14} />
            </Button>
          )}
          {retryable && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onRetry}
              title="Try again now"
              aria-label="Try again now"
            >
              <RotateCcw size={14} />
            </Button>
          )}
          {(active || retryable) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onCancel}
              title="Stop trying"
              aria-label="Stop trying"
            >
              <X size={14} />
            </Button>
          )}
        </div>
      </div>
      {searching && (
        <ManualSearchDialog item={item} onClose={() => setSearching(false)} onQueued={onChanged} />
      )}
    </li>
  )
}

function Cover({ url, kind }: { url: string | null; kind: 'album' | 'track' }) {
  const [failed, setFailed] = useState(false)
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        className="w-12 h-12 rounded object-cover shrink-0"
        onError={() => setFailed(true)}
      />
    )
  }
  const Icon = kind === 'album' ? Disc3 : Music
  return (
    <div className="w-12 h-12 rounded bg-bg flex items-center justify-center shrink-0">
      <Icon size={20} className="text-muted" />
    </div>
  )
}
