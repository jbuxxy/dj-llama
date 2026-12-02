import { useState } from 'react'
import type { JobRun } from '../lib/api'
import { formatDuration, formatRelativeTime } from '../lib/format-time'
import { readableProblem, SOURCE_LABELS } from './system-health-card'

const TYPE_LABEL_KEYS: Record<string, string> = {
  pipeline: 'Discovery Scan',
  quick_discover: 'Quick Discover',
  target: 'Download Request',
  playlist: 'Playlist',
  library_sync: 'Library Sync',
}

function jobDescription(job: JobRun): string {
  const meta = job.metadata ?? {}
  switch (job.type) {
    case 'pipeline':
      return meta.trigger === 'scheduled' ? 'Scheduled scan' : 'Manual scan'
    case 'quick_discover':
      return meta.seedArtist ? `Seed: ${meta.seedArtist}` : 'Quick discover'
    case 'target':
      return meta.artistName ? `${meta.action ?? 'add'} "${meta.artistName}"` : 'Target operation'
    case 'playlist':
      return String(meta.playlistName ?? 'Playlist generation')
    case 'library_sync':
      return ''
    default:
      return job.type
  }
}

function jobStats(job: JobRun): string {
  const meta = job.metadata ?? {}
  const parts: string[] = []
  if (meta.artistsDiscovered != null) parts.push(`${meta.artistsDiscovered} discovered`)
  if (meta.artistsStored != null) parts.push(`${meta.artistsStored} stored`)
  if (meta.artistsFound != null) parts.push(`${meta.artistsFound} found`)
  if (meta.artistsNew != null) parts.push(`${meta.artistsNew} new`)
  if (meta.trackCount != null) parts.push(`${meta.trackCount} tracks`)
  return parts.join(' / ')
}

export function JobRunRow({ job }: { job: JobRun }) {
  const [expanded, setExpanded] = useState(false)
  const typeLabelKey = TYPE_LABEL_KEYS[job.type]
  const metadata = job.metadata ?? {}

  const statusDot =
    job.status === 'completed'
      ? 'bg-approve'
      : job.status === 'failed'
        ? 'bg-reject'
        : job.status === 'stuck'
          ? 'bg-amber-400'
          : job.status === 'interrupted'
            ? 'bg-muted/50'
            : 'bg-accent animate-pulse'
  // Older runs can name a source that has since been removed (Last.fm).
  const sourceResults = Object.entries(job.sourceResults ?? {}).filter(
    ([source]) => source in SOURCE_LABELS,
  )
  const resultTone = (status: string) =>
    status === 'ok' ? 'text-approve' : status === 'error' ? 'text-reject' : 'text-muted'

  const statsText = jobStats(job)

  return (
    // biome-ignore lint/a11y/useSemanticElements: nested interactive elements require div wrapper
    <div
      className={`cursor-pointer border-b border-border px-4 py-3 hover:bg-surface-alt ${
        job.status === 'stuck' ? 'bg-amber-500/5' : ''
      }`}
      onClick={() => setExpanded(!expanded)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && setExpanded(!expanded)}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`}
            role="img"
            aria-label={job.status}
          />
          <span className="text-sm font-medium text-text">
            {typeLabelKey ? typeLabelKey : job.type}
          </span>
          <span className="text-sm text-muted">{jobDescription(job)}</span>
          {job.status === 'stuck' && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-xs text-amber-600">
              stuck
            </span>
          )}
          {job.status === 'waiting_ai' && (
            <span
              className="rounded bg-blue-500/15 px-1.5 py-0.5 text-xs text-blue-500"
              title="Waiting on the AI provider's batch API (cheaper mode). Can take minutes to hours."
            >
              waiting for AI batch
            </span>
          )}
          {job.status === 'interrupted' && (
            <span
              className="rounded bg-muted/15 px-1.5 py-0.5 text-xs text-muted"
              title="DJ Llama restarted while this was running"
            >
              interrupted
            </span>
          )}
        </div>
        <div className="flex items-center gap-4 text-xs text-muted">
          <span>{formatDuration(job.durationMs)}</span>
          <span>{formatRelativeTime(job.startedAt)}</span>
        </div>
      </div>

      {statsText && <div className="mt-1 text-xs text-muted">{statsText}</div>}

      {sourceResults.length > 0 && !expanded && (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {sourceResults.map(([source, result]) => (
            <span key={source} className={resultTone(result.status)}>
              {SOURCE_LABELS[source] ?? source}{' '}
              {result.status === 'ok' ? '✓' : result.status === 'error' ? '✕' : '–'}
            </span>
          ))}
        </div>
      )}

      {expanded && (
        <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
          {job.error && (
            <div className="rounded bg-reject/10 p-2 text-reject break-words">
              <strong>Error:</strong> {readableProblem(job.error)}
            </div>
          )}
          {sourceResults.length > 0 && (
            <div>
              <strong className="text-muted">Source Results:</strong>
              <div className="mt-1 space-y-1">
                {sourceResults.map(([source, result]) => (
                  <div key={source} className="flex justify-between gap-4">
                    <span className="shrink-0">{SOURCE_LABELS[source] ?? source}</span>
                    <span className={`text-right break-words ${resultTone(result.status)}`}>
                      {result.status}
                      {result.artists != null && ` (${result.artists} artists)`}
                      {result.ms != null && ` ${result.ms}ms`}
                      {result.error && ` - ${readableProblem(result.error)}`}
                      {result.reason && ` - ${result.reason}`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {Object.keys(metadata).length > 0 && (
            <div>
              <strong className="text-muted">Metadata:</strong>
              <pre className="mt-1 overflow-auto rounded bg-surface-alt p-2 text-xs">
                {JSON.stringify(metadata, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
