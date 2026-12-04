import { formatShortDate } from './intl'
import { describeSchedule } from './schedule'

export function formatSchedule(cron: string | null): string {
  if (!cron) return 'Manual'
  return describeSchedule(cron)
}

/** Schedule for a list row: "Daily 5:00 AM", "Mondays 8:00 AM". */
export function formatScheduleShort(cron: string | null): string {
  return formatSchedule(cron)
    .replace(/^Every day at /, 'Daily ')
    .replace(/^Every (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) at /, '$1s ')
    .replace(/^Monthly on the (\w+) at /, 'Monthly, $1, ')
}

/** "just now", "5m ago", "14h ago", "4d ago", else a date. */
export function formatAgoShort(dateStr: string): string {
  const minutes = Math.round((Date.now() - new Date(dateStr).getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return formatShortDate(new Date(dateStr))
}

export function formatPlaylistRelativeTime(dateStr: string | null, neverLabel: string): string {
  if (!dateStr) return neverLabel
  const date = new Date(dateStr)
  const diffMinutes = Math.round((Date.now() - date.getTime()) / 60_000)
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  if (Math.abs(diffMinutes) < 1) return formatter.format(0, 'second')
  if (Math.abs(diffMinutes) < 60) return formatter.format(-diffMinutes, 'minute')
  const diffHours = Math.round(diffMinutes / 60)
  if (Math.abs(diffHours) < 24) return formatter.format(-diffHours, 'hour')
  const diffDays = Math.round(diffHours / 24)
  if (Math.abs(diffDays) < 30) return formatter.format(-diffDays, 'day')
  return formatShortDate(date)
}

export const STRATEGY_BADGES: Record<string, { label: string; className: string }> = {
  weekly_digest: {
    label: 'Weekly Digest',
    className: 'bg-blue-500/15 text-blue-400',
  },
  genre_focus: {
    label: 'Genre Focus',
    className: 'bg-green-500/15 text-green-400',
  },
  mood_mix: { label: 'Mood Mix', className: 'bg-purple-500/15 text-purple-400' },
  rediscover: { label: 'Rediscover', className: 'bg-amber-500/15 text-amber-400' },
  daily_mix: { label: 'Daily Mix', className: 'bg-accent/15 text-accent' },
  ai_prompt: { label: 'Custom', className: 'bg-pink-500/15 text-pink-400' },
  import: { label: 'Imported', className: 'bg-sky-500/15 text-sky-400' },
  seasonal: { label: 'Seasonal', className: 'bg-orange-500/15 text-orange-400' },
}

export function strategyBadge(strategy: string): { label: string; className: string } {
  return STRATEGY_BADGES[strategy] ?? { label: strategy, className: 'bg-accent/15 text-accent' }
}

export const STATUS_BADGES: Record<string, { label: string; className: string }> = {
  pending_review: {
    label: 'Pending Review',
    className: 'bg-amber-500/15 text-amber-400',
  },
  expired: { label: 'Expired', className: 'bg-muted/20 text-muted' },
}
