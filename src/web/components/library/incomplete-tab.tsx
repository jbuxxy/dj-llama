import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { useDebouncedValue } from '../../hooks/use-debounced-value'
import {
  duplicateCoverUrl,
  fetchIncompleteAlbum,
  getIncompleteAlbums,
  type IncompleteAlbumView,
} from '../../lib/api'
import { PagerBar } from '../pager-bar'
import { AlbumCover } from '../requests/album-cover'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Loading } from '../ui/loading'

// Library > Incomplete (admins): albums with songs missing, and a button to
// get the rest.

const PAGE = 25
const SHOWN = 12
const OUTCOME: Record<string, string> = {
  owned: 'Every song on the catalog version is already here.',
  unmonitored: 'The songs missing here were deleted before. See the Unmonitored tab.',
  unknown: "Couldn't find this album in any catalog.",
}

function missingText(a: IncompleteAlbumView) {
  const discs = a.missing.some((m) => m.disc > 1)
  const names = a.missing.slice(0, SHOWN).map((m) => {
    const no = m.track == null ? null : discs ? `${m.disc}-${m.track}` : String(m.track)
    if (!m.title) return no ?? '?'
    return no ? `${no}. ${m.title}` : m.title
  })
  const more = a.missing.length - names.length
  return `${a.total == null ? 'Track numbers missing: ' : 'Missing: '}${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export function IncompleteTab() {
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const q = useDebouncedValue(search.trim(), 250)
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['incomplete-albums', q, page],
    queryFn: () => getIncompleteAlbums({ q: q || undefined, limit: PAGE, offset: page * PAGE }),
    placeholderData: keepPreviousData,
  })
  const get = useMutation({
    mutationFn: fetchIncompleteAlbum,
    onSuccess: (r) => {
      const problem = OUTCOME[r.outcome]
      if (problem) toast.info(problem)
      else toast.success('Queued. Follow it on the Requests page.')
      return qc.invalidateQueries({ queryKey: ['incomplete-albums'] })
    },
    onError: (err) => toast.error(errMsg(err)),
  })

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted">
          {data ? `${data.total.toLocaleString()} ${data.total === 1 ? 'album' : 'albums'}. ` : ''}
          For albums DJ Llama didn't download, only gaps in the track numbers show.
        </p>
        <Input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            setPage(0)
          }}
          placeholder="Find an album or artist..."
          aria-label="Find incomplete albums"
          className="sm:w-72 shrink-0"
        />
      </div>
      {isLoading ? (
        <Loading />
      ) : isError ? (
        <p className="text-sm text-reject">{errMsg(error)}</p>
      ) : !data?.items.length ? (
        <p className="text-sm text-muted">No incomplete albums.</p>
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <ul className="divide-y divide-border">
            {data.items.map((a) => (
              <li key={a.key} className="flex items-start justify-between gap-3 px-4 py-3">
                <AlbumCover
                  url={
                    a.coverUrl ??
                    (a.coverSongId == null ? undefined : duplicateCoverUrl(a.coverSongId))
                  }
                  medium
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-text break-words">{a.title}</p>
                  <p className="text-xs text-muted">
                    {a.artistName} ·{' '}
                    {a.total == null
                      ? `${a.have} ${a.have === 1 ? 'song' : 'songs'} here`
                      : `${a.have} of ${a.total} songs`}
                  </p>
                  <p className="text-xs text-muted mt-1 break-words">{missingText(a)}</p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  disabled={a.downloading || (get.isPending && get.variables === a.key)}
                  onClick={() => get.mutate(a.key)}
                  aria-label={`Get missing songs for ${a.title}`}
                >
                  <Download size={14} aria-hidden="true" className="mr-1" />
                  {a.downloading ? 'Downloading' : 'Get missing'}
                </Button>
              </li>
            ))}
          </ul>
          <PagerBar page={page} totalPages={Math.ceil(data.total / PAGE)} onPageChange={setPage} />
        </div>
      )}
    </div>
  )
}
