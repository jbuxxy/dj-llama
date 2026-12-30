import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { getOwnedSongs, type OwnedSong } from '../../lib/api'
import { Button } from '../ui/button'
import { type AlbumGroup, byAlbum, songCount } from './song-groups'
import { useDeleteSongs } from './use-delete-songs'

const AFTER =
  'Files stay in the trash (Library > Duplicates) for 30 days. Nothing downloads them again unless you ask.'

/** The files the library has by an artist, or of one album, with Delete (admins). */
export function OwnedSongs({ artist, album }: { artist: string; album?: string }) {
  const { data } = useQuery({
    queryKey: ['library-songs', artist, album ?? null],
    queryFn: () => getOwnedSongs(artist, album),
  })
  const { ask, busy, dialog } = useDeleteSongs()
  const [open, setOpen] = useState<Set<string>>(new Set())
  if (!data?.items.length) return null
  const groups = byAlbum(data.items)

  const askSong = (s: OwnedSong) =>
    ask({ ids: [s.id], title: `Delete "${s.title}"?`, message: AFTER, confirmLabel: 'Delete' })
  const askAlbum = (g: AlbumGroup<OwnedSong>) =>
    ask({
      ids: g.songs.map((s) => s.id),
      title: `Delete "${g.title}"?`,
      message: `This deletes ${songCount(g.songs.length)}. ${AFTER}`,
      confirmLabel: 'Delete',
    })

  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">
        In Your Library ({songCount(data.items.length)})
      </h2>
      <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
        {groups.map((g) => {
          const shown = !!album || open.has(g.key)
          const Arrow = shown ? ChevronDown : ChevronRight
          return (
            <li key={g.key}>
              <div className="flex items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  aria-expanded={shown}
                  disabled={!!album}
                  onClick={() =>
                    setOpen((prev) => {
                      const next = new Set(prev)
                      if (!next.delete(g.key)) next.add(g.key)
                      return next
                    })
                  }
                  className="flex flex-1 min-w-0 items-center gap-2 text-left"
                >
                  {!album && <Arrow size={14} aria-hidden="true" className="shrink-0 text-muted" />}
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-text">{g.title}</span>
                    <span className="block text-xs text-muted">{songCount(g.songs.length)}</span>
                  </span>
                </button>
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  disabled={busy}
                  onClick={() => askAlbum(g)}
                  aria-label={`Delete all of ${g.title}`}
                >
                  <Trash2 size={14} aria-hidden="true" className="mr-1" />
                  Delete
                </Button>
              </div>
              {shown && (
                <ul className="border-t border-border bg-bg">
                  {g.songs.map((s) => (
                    <li key={s.id} className="flex items-center gap-3 px-3 py-1.5 text-sm">
                      <span className="w-6 shrink-0 text-right text-xs text-muted">
                        {s.trackNumber ?? ''}
                      </span>
                      <span className="flex-1 min-w-0 truncate text-text">
                        {s.title}
                        {s.missing && <span className="ml-2 text-xs text-warning">Missing</span>}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="shrink-0"
                        disabled={busy}
                        onClick={() => askSong(s)}
                        aria-label={`Delete ${s.title}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
      {dialog}
    </section>
  )
}
