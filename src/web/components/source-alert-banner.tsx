import { useQueryClient } from '@tanstack/react-query'
import { CircleAlert, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { useSourceAlerts } from '../hooks/use-source-alerts'
import { checkSourcesNow, type SourceAlert } from '../lib/api'
import { formatRelativeTime } from '../lib/format-time'
import { queryKeys } from '../lib/query-keys'
import { readableProblem } from './system-health-card'
import { Button, buttonVariants } from './ui/button'

function headline(a: SourceAlert): string {
  if (a.kind === 'login') {
    return a.source === 'deezer'
      ? `${a.name} can’t log in — its ARL token has probably expired.`
      : `${a.name} is refusing access — check its login or API key.`
  }
  if (a.kind === 'bot_check') {
    return `${a.name} is asking for a bot check, so its downloads are paused${a.retryAt ? ` — trying again ${formatRelativeTime(a.retryAt)}` : ''}.`
  }
  return `${a.name} isn’t responding.`
}

/**
 * Top-of-dashboard alert when a download getter (Deezer, Soulseek, Usenet,
 * YouTube) is down or needs a fresh login. Admins only; hides itself when
 * every getter is fine.
 */
export function SourceAlertBanner({ isAdmin }: { isAdmin: boolean }) {
  const alerts = useSourceAlerts(isAdmin)
  const qc = useQueryClient()
  const [checking, setChecking] = useState(false)
  if (!isAdmin || alerts.length === 0) return null

  async function recheck() {
    setChecking(true)
    try {
      const { alerts: now } = await checkSourcesNow()
      qc.setQueryData(queryKeys.sourceAlerts, { alerts: now })
      if (now.length === 0) toast.success('All download sources are working again')
      else toast.error(`${now.map((a) => a.name).join(', ')} still not working`)
    } catch {
      toast.error('Could not check the sources')
    } finally {
      setChecking(false)
    }
  }

  const needsFix = alerts.some((a) => a.kind === 'login')
  return (
    <section
      role="alert"
      aria-label="Download sources need attention"
      className="rounded-lg border border-reject/50 bg-reject/10 p-4 space-y-3"
    >
      <div className="flex items-start gap-3">
        <CircleAlert size={20} className="mt-0.5 shrink-0 text-reject" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2">
          <h2 className="text-sm font-semibold text-text">
            {alerts.length === 1
              ? `${alerts[0]?.name} isn’t working`
              : `${alerts.length} download sources aren’t working`}
          </h2>
          <ul className="space-y-1.5">
            {alerts.map((a) => (
              <li key={a.source} className="text-sm text-text">
                <span>{headline(a)}</span>{' '}
                {a.since && (
                  <span className="text-muted">Since {formatRelativeTime(a.since)}.</span>
                )}
                {a.kind !== 'bot_check' && readableProblem(a.message) && (
                  <span className="block text-xs text-muted break-words">
                    {readableProblem(a.message)}
                  </span>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted">
            Downloads skip {alerts.length === 1 ? 'it' : 'them'} and use the other sources until{' '}
            {alerts.length === 1 ? 'it’s' : 'they’re'} fixed.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 pl-8">
        <Link
          to="/settings?tab=downloader"
          className={buttonVariants({ size: 'sm', variant: needsFix ? 'default' : 'outline' })}
        >
          Fix in Settings
        </Link>
        <Button size="sm" variant="outline" onClick={recheck} disabled={checking}>
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} aria-hidden="true" />
          {checking ? 'Checking…' : 'Check again'}
        </Button>
      </div>
    </section>
  )
}
