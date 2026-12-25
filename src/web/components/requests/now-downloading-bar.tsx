import { ChevronRight, Loader2 } from 'lucide-react'
import type { ActivityItem } from '../../lib/api'

/**
 * Phones only: what's downloading right now, docked above the bottom nav so
 * progress stays in view while searching. Tapping it opens the queue.
 */
export function NowDownloadingBar({
  items,
  total,
  onOpen,
}: {
  items: ActivityItem[]
  /** Everything in the queue, including what hasn't started. */
  total: number
  onOpen: () => void
}) {
  const current = items.find((i) => i.status === 'downloading') ?? items[0]
  if (!current) return null
  const percent = current.status === 'downloading' ? current.progress : null
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${current.title}${percent != null ? `, ${percent}%` : ''}. Open the download queue`}
      className="fixed inset-x-2 bottom-16 z-30 overflow-hidden rounded-lg border border-border bg-surface text-left shadow-lg md:hidden"
    >
      <span className="flex items-center gap-2.5 px-3 py-2.5">
        <Loader2
          size={16}
          className="shrink-0 animate-spin text-accent motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate text-sm text-text">{current.title}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted">
          {percent != null && `${percent}%`}
          {total > 1 && `${percent != null ? ' · ' : ''}${total - 1} more`}
        </span>
        <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
      </span>
      <span className="block h-0.5 bg-border">
        <span
          className="block h-full bg-accent transition-all"
          style={{ width: `${percent ?? 0}%` }}
        />
      </span>
    </button>
  )
}
