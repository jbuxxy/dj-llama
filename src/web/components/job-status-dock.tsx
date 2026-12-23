import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type ActivityJob, isActive, isWatched, useActivity } from '../lib/activity'
import { cn } from '../lib/utils'
import { JobProgressBar } from './activity-center'

const COLLAPSE_MS = 2800

function statusLine(job: ActivityJob): string {
  const count =
    job.current !== undefined && job.total !== undefined && job.total > 0
      ? `${job.current}/${job.total}`
      : undefined
  if (job.status === 'queued') {
    return job.queuePosition ? `Queued · #${job.queuePosition}` : 'Queued'
  }
  return [job.message, count].filter(Boolean).join(' · ') || 'Working...'
}

function chipText(jobs: ActivityJob[]): string {
  if (jobs.length === 1) return statusLine(jobs[0]!)
  const imports = jobs.every((job) => job.kind === 'playlist')
  const noun = imports ? 'import' : 'task'
  return `${jobs.length} ${noun}s`
}

/**
 * Live status for work this tab started. It opens so the progress is obvious,
 * then collapses to a chip that stays out of the way. Tap the chip to open it
 * again, and Minimize to put it back.
 */
export function JobStatusDock() {
  const jobs = useActivity().filter((job) => isActive(job) && isWatched(job))
  const idKey = jobs.map((job) => job.id).join('|')
  const [expanded, setExpanded] = useState(false)
  const holdOpen = useRef(false)
  const known = useRef(new Set<string>())
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!idKey) return
    const ids = idKey.split('|')
    const fresh = ids.some((id) => !known.current.has(id))
    for (const id of ids) known.current.add(id)
    if (!fresh) return
    holdOpen.current = false
    setExpanded(true)
    const timer = window.setTimeout(() => {
      if (!holdOpen.current) setExpanded(false)
    }, COLLAPSE_MS)
    return () => window.clearTimeout(timer)
  }, [idKey])

  useEffect(() => {
    if (!expanded) return
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        holdOpen.current = false
        setExpanded(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [expanded])

  if (jobs.length === 0) return null

  function show() {
    holdOpen.current = true
    setExpanded(true)
  }

  function hide() {
    holdOpen.current = false
    setExpanded(false)
  }

  return (
    <div
      ref={rootRef}
      className="fixed z-[60] left-3 w-fit max-w-[min(18rem,calc(100vw-5.5rem))]"
      style={{ top: 'calc(env(safe-area-inset-top) + 4.25rem)' }}
    >
      {expanded ? (
        <section
          aria-label="In progress"
          className="rounded-lg border border-border bg-surface shadow-xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <p className="text-xs font-medium text-muted">In progress</p>
            <button
              type="button"
              onClick={hide}
              className="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-text hover:bg-bg"
            >
              <ChevronDown size={14} aria-hidden="true" />
              Minimize
            </button>
          </div>
          <ul className="max-h-[40vh] overflow-y-auto">
            {jobs.map((job) => (
              <li key={job.id} className="space-y-1.5 px-3 py-2.5">
                <p className="truncate text-sm font-medium text-text">{job.label}</p>
                <p className="truncate text-xs text-muted">{statusLine(job)}</p>
                <JobProgressBar job={job} />
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <button
          type="button"
          onClick={show}
          aria-expanded={false}
          aria-label={`Show status: ${chipText(jobs)}`}
          className={cn(
            'flex max-w-full items-center gap-1.5 rounded-full border border-border bg-surface py-1.5 pl-2.5 pr-2 text-left shadow-lg',
            'text-xs font-medium text-text hover:bg-bg',
          )}
        >
          <Loader2 size={14} className="shrink-0 animate-spin text-accent" aria-hidden="true" />
          <span className="truncate">{chipText(jobs)}</span>
          <ChevronUp size={14} className="shrink-0 text-muted" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
