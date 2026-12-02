import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import {
  LibraryUnreconciledAlbumRowComponent,
  LibraryUnreconciledRowComponent,
} from '../components/library-unreconciled-row'
import { getLibraryUnreconciled, getLibraryUnreconciledAlbums } from '../lib/api'

const ALBUMS_PER_PAGE = 20

export function LibraryReconciliationPage({ embedded = false }: { embedded?: boolean }) {
  const queryClient = useQueryClient()
  const [albumPage, setAlbumPage] = useState(1)
  const { data, error, isError, isLoading } = useQuery({
    queryKey: ['library', 'unreconciled'],
    queryFn: getLibraryUnreconciled,
  })
  const {
    data: albumData,
    error: albumError,
    isError: isAlbumError,
    isLoading: isAlbumLoading,
  } = useQuery({
    queryKey: ['library', 'unreconciled-albums'],
    queryFn: getLibraryUnreconciledAlbums,
  })

  const items = data?.items ?? []
  const albumItems = albumData?.items ?? []
  const albumTotal = albumItems.length
  const albumPageCount = Math.max(1, Math.ceil(albumTotal / ALBUMS_PER_PAGE))

  useEffect(() => {
    if (albumPage > albumPageCount) setAlbumPage(albumPageCount)
  }, [albumPage, albumPageCount])

  const albumPageStart = (albumPage - 1) * ALBUMS_PER_PAGE
  const albumPageItems = albumItems.slice(albumPageStart, albumPageStart + ALBUMS_PER_PAGE)
  // By source, then one row per name (a source can list one artist twice).
  const grouped = new Map<
    string,
    Array<{ row: (typeof items)[number]; duplicates: typeof items }>
  >()
  for (const row of items) {
    const list = grouped.get(row.source) ?? []
    const same = list.find((g) => g.row.nameNormalized === row.nameNormalized)
    if (same) same.duplicates.push(row)
    else list.push({ row, duplicates: [] })
    grouped.set(row.source, list)
  }

  function handleResolved() {
    queryClient.invalidateQueries({ queryKey: ['library', 'unreconciled'] })
    queryClient.invalidateQueries({ queryKey: ['library', 'unreconciled-albums'] })
    queryClient.invalidateQueries({ queryKey: ['library', 'sources'] })
  }

  return (
    <div className={embedded ? 'space-y-6' : 'p-6 space-y-6 max-w-6xl mx-auto'}>
      <div className="space-y-1">
        <h2
          className={
            embedded
              ? 'text-sm font-semibold text-text uppercase tracking-wide'
              : 'text-2xl font-display tracking-wide text-text'
          }
        >
          Unmatched Artists
        </h2>
        <p className="text-sm text-muted">
          {isLoading
            ? 'Loading unmatched artists...'
            : `${[...grouped.values()].reduce((n, g) => n + g.length, 0)} artists could not be automatically matched to MusicBrainz.`}
        </p>
      </div>

      {isLoading && (
        <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center text-muted text-sm">
          Loading unmatched artists...
        </div>
      )}

      {isError && (
        <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center space-y-2">
          <div className="text-sm text-text">Could not load unmatched artists.</div>
          <div className="text-sm text-muted">
            {error instanceof Error ? error.message : 'Unknown error'}
          </div>
        </div>
      )}

      {!isLoading && !isError && items.length === 0 && (
        <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center text-muted text-sm">
          No unmatched artists. Your library is fully matched.
        </div>
      )}

      {!isError &&
        [...grouped.entries()].map(([source, rows]) => (
          <section key={source} className="space-y-3">
            <h2 className="text-sm font-semibold text-text uppercase tracking-wide">
              {source} ({rows.length})
            </h2>
            <div className="space-y-2">
              {rows.map(({ row, duplicates }) => (
                <LibraryUnreconciledRowComponent
                  key={row.id}
                  row={row}
                  duplicates={duplicates}
                  onResolved={handleResolved}
                />
              ))}
            </div>
          </section>
        ))}

      <section className="space-y-3">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-text uppercase tracking-wide">
            Unmatched Albums
          </h2>
          <p className="text-sm text-muted">
            {isAlbumLoading
              ? 'Loading unmatched albums...'
              : `${albumTotal} albums could not be automatically matched to MusicBrainz.`}
          </p>
        </div>

        {isAlbumLoading && (
          <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center text-muted text-sm">
            Loading unmatched albums...
          </div>
        )}

        {isAlbumError && (
          <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center space-y-2">
            <div className="text-sm text-text">Could not load unmatched albums.</div>
            <div className="text-sm text-muted">
              {albumError instanceof Error ? albumError.message : 'Unknown error'}
            </div>
          </div>
        )}

        {!isAlbumLoading && !isAlbumError && albumItems.length === 0 && (
          <div className="bg-surface border border-border rounded-lg px-4 py-8 text-center text-muted text-sm">
            No unmatched albums.
          </div>
        )}

        {!isAlbumError && albumTotal > 0 && (
          <div className="space-y-3">
            <div className="space-y-2">
              {albumPageItems.map((row) => (
                <LibraryUnreconciledAlbumRowComponent
                  key={row.id}
                  row={row}
                  onResolved={handleResolved}
                />
              ))}
            </div>

            {albumPageCount > 1 && (
              <div className="flex items-center justify-between gap-3 pt-2">
                <div className="text-xs text-muted">
                  Showing {albumPageStart + 1}-
                  {Math.min(albumPageStart + ALBUMS_PER_PAGE, albumTotal)} of {albumTotal}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAlbumPage((p) => Math.max(1, p - 1))}
                    disabled={albumPage === 1}
                    className="px-2.5 py-1 text-xs font-medium text-text border border-border rounded hover:opacity-90 disabled:opacity-40 transition-opacity"
                  >
                    Previous
                  </button>
                  <span className="text-xs text-muted tabular-nums">
                    Page {albumPage} / {albumPageCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => setAlbumPage((p) => Math.min(albumPageCount, p + 1))}
                    disabled={albumPage === albumPageCount}
                    className="px-2.5 py-1 text-xs font-medium text-text border border-border rounded hover:opacity-90 disabled:opacity-40 transition-opacity"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
