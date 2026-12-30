import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { downloadGoneSongs, type GoneList, getGoneSongs } from '../../lib/api'
import { formatRelativeTime } from '../../lib/format-time'
import { Button } from '../ui/button'
import { Loading } from '../ui/loading'
import { byAlbum, songCount } from './song-groups'
import { useDeleteSongs } from './use-delete-songs'

// Library > Missing (files that can't be found) and Library > Unmonitored
// (songs deleted here or in Plex). Both can be downloaded again, for admins.

const PAGE = 50
const TEXT = {
  missing: {
    empty: 'No missing songs.',
    intro: 'They come back by themselves when the file does, for example when a drive is back on.',
    since: 'missing since',
    get: 'Download again',
  },
  unmonitored: {
    empty: 'Nothing deleted.',
    intro: 'Playlists and followed artists skip these. Monitor downloads a song again.',
    since: 'deleted',
    get: 'Monitor',
  },
} satisfies Record<GoneList, Record<string, string>>

export function GoneTab({ list }: { list: GoneList }) {
  const text = TEXT[list]
  const qc = useQueryClient()
  const [limit, setLimit] = useState(PAGE)
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['library-gone', list],
    queryFn: () => getGoneSongs(list),
  })
  const { ask, busy, dialog } = useDeleteSongs()
  const get = useMutation({
    mutationFn: (ids: number[]) => downloadGoneSongs(list, ids),
    onSuccess: (r) => {
      if (r.queued > 0) toast.success('Queued. Follow it on the Requests page.')
      else toast.info('Already in the library.')
      return qc.invalidateQueries({ queryKey: ['library-gone'] })
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  if (isLoading) return <Loading />
  if (isError) return <p className="text-sm text-reject">{errMsg(error)}</p>
  if (!data?.items.length) return <p className="text-sm text-muted">{text.empty}</p>
  const groups = byAlbum(data.items)
  const disabled = busy || get.isPending

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">
        {songCount(data.items.length)}. {text.intro}
      </p>
      <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
        {groups.slice(0, limit).map((g) => {
          const ids = g.songs.map((s) => s.id)
          return (
            <li
              key={g.key}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-text break-words">{g.title}</p>
                <p className="text-xs text-muted">
                  {g.artistName} · {songCount(ids.length)} · {text.since}{' '}
                  {formatRelativeTime(g.songs[0]?.since ?? '')}
                </p>
                <p className="mt-1 text-xs text-muted break-words">
                  {g.songs.map((s) => s.title).join(', ')}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                {list === 'missing' && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    aria-label={`Forget ${g.title}`}
                    onClick={() =>
                      ask({
                        ids,
                        title: `Forget "${g.title}"?`,
                        message: `This takes ${songCount(ids.length)} out of the library. Nothing downloads them again unless you ask. If their drive is only offline, they return when it does.`,
                        confirmLabel: 'Forget',
                      })
                    }
                  >
                    Forget
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  aria-label={`${text.get}: ${g.title}`}
                  onClick={() => get.mutate(ids)}
                >
                  <Download size={14} aria-hidden="true" className="mr-1" />
                  {text.get}
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
      {groups.length > limit && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
            Show More
          </Button>
        </div>
      )}
      {dialog}
    </div>
  )
}
