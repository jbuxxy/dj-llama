import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  type FollowedArtist,
  listFollows,
  type NewReleaseMode,
  setFollowMode,
  unfollowArtist,
} from '../../lib/api'
import { CollapsibleCard } from '../collapsible-card'
import { Input } from '../ui/input'
import { Segmented } from '../ui/segmented'

const MODES = [
  { value: 'auto', label: 'Download' },
  { value: 'ask', label: 'Ask me' },
  { value: 'off', label: 'Off' },
] as const satisfies ReadonlyArray<{ value: NewReleaseMode; label: string }>

const PAGE = 50

/**
 * Every followed artist and what their new releases do -- downloaded
 * automatically, waiting for an OK on the Requests page, or nothing (an
 * import from Lidarr starts every artist at Off). Change it any time.
 */
export function FollowedArtists() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [shown, setShown] = useState(PAGE)
  const follows = useQuery({ queryKey: ['follows'], queryFn: listFollows })

  const setMode = useMutation({
    mutationFn: ({ id, mode }: { id: number; mode: NewReleaseMode }) => setFollowMode(id, mode),
    onMutate: async ({ id, mode }) => {
      qc.setQueryData<{ follows: FollowedArtist[] }>(['follows'], (old) =>
        old
          ? { follows: old.follows.map((f) => (f.id === id ? { ...f, newReleases: mode } : f)) }
          : old,
      )
    },
    onError: () => {
      toast.error("Couldn't change that follow")
      void qc.invalidateQueries({ queryKey: ['follows'] })
    },
  })
  const unfollow = useMutation({
    mutationFn: (id: number) => unfollowArtist(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['follows'] }),
    onError: () => toast.error("Couldn't unfollow"),
  })

  const all = follows.data?.follows ?? []
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return needle ? all.filter((f) => f.artistName.toLowerCase().includes(needle)) : all
  }, [all, q])
  const counts = useMemo(
    () =>
      Object.fromEntries(
        MODES.map((m) => [m.value, all.filter((f) => f.newReleases === m.value).length]),
      ),
    [all],
  )

  return (
    <CollapsibleCard
      defaultCollapsed
      title="Followed Artists"
      subtitle={
        all.length > 0
          ? `${all.length} followed: ${counts.auto} download new releases, ${counts.ask} ask first, ${counts.off} off.`
          : 'Artists you follow for new releases appear here.'
      }
    >
      {all.length === 0 ? (
        <p className="text-sm text-muted">
          {follows.isLoading ? 'Loading...' : 'Not following anyone yet.'}
        </p>
      ) : (
        <div className="space-y-3">
          <Input
            type="search"
            placeholder="Find an artist"
            aria-label="Find a followed artist"
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setShown(PAGE)
            }}
          />
          <ul className="divide-y divide-border">
            {filtered.slice(0, shown).map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 truncate text-sm text-text">{f.artistName}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <Segmented
                    label={`New releases from ${f.artistName}`}
                    size="sm"
                    options={MODES}
                    value={f.newReleases}
                    onChange={(mode) => setMode.mutate({ id: f.id, mode })}
                  />
                  <button
                    type="button"
                    className="p-1 text-muted hover:text-reject"
                    aria-label={`Unfollow ${f.artistName}`}
                    title="Unfollow"
                    onClick={() => unfollow.mutate(f.id)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
          {filtered.length > shown && (
            <button
              type="button"
              className="text-xs text-accent underline"
              onClick={() => setShown((n) => n + PAGE)}
            >
              Show {Math.min(PAGE, filtered.length - shown)} more of {filtered.length - shown}
            </button>
          )}
          {filtered.length === 0 && (
            <p className="text-sm text-muted">No followed artist matches.</p>
          )}
        </div>
      )}
    </CollapsibleCard>
  )
}
