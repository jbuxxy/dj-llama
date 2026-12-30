import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Disc3, Music, Search } from 'lucide-react'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArtistThumb } from '../components/artist-thumb'
import { DuplicatesTab } from '../components/library/duplicates-tab'
import { GoneTab } from '../components/library/gone-tab'
import { IncompleteTab } from '../components/library/incomplete-tab'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Loading } from '../components/ui/loading'
import { Modal } from '../components/ui/modal'
import { Segmented } from '../components/ui/segmented'
import { useDebouncedValue } from '../hooks/use-debounced-value'
import { useMe } from '../hooks/use-me'
import {
  getLibraryArtists,
  getLibraryRecent,
  getLibrarySummary,
  type LibrarySummary,
  type RecentAddition,
} from '../lib/api'
import { formatRelativeTime } from '../lib/format-time'

// Library: what's already yours. Headline numbers, what the downloader
// recently brought in, and every artist you own music by, A-Z.

const LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
const PAGE = 60
const TIER_STYLE: Record<string, { label: string; className: string }> = {
  hires: { label: 'Hi-Res', className: 'bg-accent' },
  lossless: { label: 'Lossless', className: 'bg-approve' },
  high: { label: 'High', className: 'bg-info' },
  standard: { label: 'Standard', className: 'bg-muted' },
  unknown: { label: 'Unknown', className: 'bg-border' },
}

type Tab = 'music' | 'duplicates' | 'incomplete' | 'missing' | 'unmonitored'
const TAB_HINT: Record<Tab, string> = {
  music: 'Everything you own, and what was added lately.',
  duplicates: 'Songs you have more than once. Pick the copy to keep.',
  incomplete: 'Albums with songs missing.',
  missing: "Songs whose file can't be found right now.",
  unmonitored: "Songs you deleted. They won't download again unless you ask.",
}
const isTab = (t: string | null): t is Tab => !!t && t in TAB_HINT

export function LibraryPage() {
  const { admin } = useMe()
  const [params, setParams] = useSearchParams()
  const wanted = params.get('tab')
  const tab: Tab = admin && isTab(wanted) ? wanted : 'music'

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-8">
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-display tracking-wide text-text mb-1">Library</h1>
          <p className="text-sm text-muted">{TAB_HINT[tab]}</p>
        </div>
        {admin && (
          <Segmented<Tab>
            label="Library section"
            value={tab}
            onChange={(t) => setParams(t === 'music' ? {} : { tab: t })}
            options={[
              { value: 'music', label: 'Music' },
              { value: 'duplicates', label: 'Duplicates' },
              { value: 'incomplete', label: 'Incomplete' },
              { value: 'missing', label: 'Missing' },
              { value: 'unmonitored', label: 'Unmonitored' },
            ]}
          />
        )}
      </div>
      {tab === 'duplicates' ? (
        <DuplicatesTab />
      ) : tab === 'incomplete' ? (
        <IncompleteTab />
      ) : tab === 'missing' || tab === 'unmonitored' ? (
        <GoneTab key={tab} list={tab} />
      ) : (
        <MusicTab />
      )}
    </div>
  )
}

function MusicTab() {
  const summary = useQuery({ queryKey: ['library-summary'], queryFn: getLibrarySummary })
  const recent = useQuery({ queryKey: ['library-recent'], queryFn: () => getLibraryRecent(18) })

  return (
    <>
      <SummaryStrip data={summary.data} loading={summary.isLoading} />

      {(recent.data?.length ?? 0) > 0 && <RecentlyAdded items={recent.data ?? []} />}

      <ArtistBrowser />
    </>
  )
}

function SummaryStrip({ data, loading }: { data?: LibrarySummary; loading: boolean }) {
  if (loading || !data) return <Loading className="h-24" />
  const tracked = data.qualityBreakdown.reduce((n, q) => n + q.count, 0)
  const stats = [
    { label: 'Artists', value: data.artists },
    { label: 'Albums', value: data.albums },
    { label: 'Added This Week', value: data.addedThisWeek },
  ]
  return (
    <div className="rounded-lg border border-border bg-surface p-4 space-y-4">
      <dl className="grid grid-cols-3 gap-4">
        {stats.map((s) => (
          <div key={s.label}>
            <dt className="text-xs text-muted">{s.label}</dt>
            <dd className="text-2xl font-semibold text-text tabular-nums">
              {s.value.toLocaleString()}
            </dd>
          </div>
        ))}
      </dl>
      {tracked > 0 && (
        <div>
          <p className="text-xs text-muted mb-1.5">
            Quality of the {tracked.toLocaleString()} songs DJ Llama knows about
          </p>
          <div className="flex h-2 rounded-full overflow-hidden bg-border" aria-hidden="true">
            {data.qualityBreakdown.map((q) => (
              <div
                key={q.tier}
                className={TIER_STYLE[q.tier]?.className ?? 'bg-border'}
                style={{ width: `${(q.count / tracked) * 100}%` }}
              />
            ))}
          </div>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs text-muted">
            {data.qualityBreakdown.map((q) => (
              <li key={q.tier} className="flex items-center gap-1.5">
                <span
                  className={`w-2 h-2 rounded-full ${TIER_STYLE[q.tier]?.className ?? 'bg-border'}`}
                />
                {TIER_STYLE[q.tier]?.label ?? q.tier}{' '}
                <span className="tabular-nums text-text">{q.count.toLocaleString()}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

const withoutSingle = (title: string) => title.replace(/\s+-\s+single$/i, '')

function RecentlyAdded({ items }: { items: RecentAddition[] }) {
  const [open, setOpen] = useState<RecentAddition | null>(null)
  return (
    <section aria-labelledby="recent-heading" className="space-y-3">
      <div className="flex items-baseline justify-between">
        <h2 id="recent-heading" className="text-sm font-semibold text-text">
          Recently Added
        </h2>
        <Link to="/requests" className="text-xs text-muted hover:text-text">
          See downloads
        </Link>
      </div>
      <ul className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3">
        {items.map((r) => {
          const card = (
            <>
              <RecentCover url={r.coverUrl} kind={r.kind} />
              <p className="mt-1.5 text-xs text-text truncate" title={r.title}>
                {withoutSingle(r.title)}
              </p>
              <p className="text-[11px] text-muted truncate">{r.artistName}</p>
              <p className="text-[11px] text-muted truncate">
                {r.kind === 'album'
                  ? `${r.songs.length} ${r.songs.length === 1 ? 'song' : 'songs'}`
                  : 'Song'}{' '}
                · {formatRelativeTime(r.completedAt)}
              </p>
            </>
          )
          return (
            <li key={r.id} className="min-w-0">
              {r.kind === 'album' ? (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setOpen(r)}
                  className="block w-full text-left hover:opacity-90"
                >
                  {card}
                </button>
              ) : (
                card
              )}
            </li>
          )
        })}
      </ul>
      {open && <RecentSongs album={open} onClose={() => setOpen(null)} />}
    </section>
  )
}

function RecentSongs({ album, onClose }: { album: RecentAddition; onClose: () => void }) {
  const added = album.songs.map((s) => formatRelativeTime(s.completedAt))
  // One date for the lot, unless the songs came in at different times.
  const together = new Set(added).size <= 1
  return (
    <Modal title={withoutSingle(album.title)} onClose={onClose}>
      <p className="text-sm text-muted">
        <Link
          to={`/requests/artist/name:${encodeURIComponent(album.artistName)}`}
          className="hover:underline"
        >
          {album.artistName}
        </Link>
        {together && ` · Added ${added[0] ?? formatRelativeTime(album.completedAt)}`}
      </p>
      <ul className="divide-y divide-border">
        {album.songs.map((s, i) => (
          <li
            key={`${s.artistName}::${s.title}`}
            className="flex items-baseline justify-between gap-3 py-2"
          >
            <span className="min-w-0 text-sm text-text break-words">
              {s.title}
              {s.artistName !== album.artistName && (
                <span className="block text-xs text-muted">{s.artistName}</span>
              )}
            </span>
            {!together && <span className="shrink-0 text-xs text-muted">{added[i]}</span>}
          </li>
        ))}
      </ul>
    </Modal>
  )
}

function RecentCover({ url, kind }: { url: string | null; kind: 'album' | 'track' }) {
  const [failed, setFailed] = useState(false)
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        loading="lazy"
        className="aspect-square w-full rounded-md object-cover bg-bg"
        onError={() => setFailed(true)}
      />
    )
  }
  const Icon = kind === 'album' ? Disc3 : Music
  return (
    <div className="aspect-square w-full rounded-md bg-bg flex items-center justify-center">
      <Icon size={28} className="text-muted" />
    </div>
  )
}

function ArtistBrowser() {
  const [q, setQ] = useState('')
  const [letter, setLetter] = useState<string | undefined>()
  const [limit, setLimit] = useState(PAGE)
  const query = useDebouncedValue(q.trim(), 250)
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['library-artists', query, letter, limit],
    queryFn: () =>
      getLibraryArtists({ q: query || undefined, letter: query ? undefined : letter, limit }),
    placeholderData: keepPreviousData,
  })

  return (
    <section aria-labelledby="artists-heading" className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 id="artists-heading" className="text-sm font-semibold text-text">
          Artists{' '}
          {data ? (
            <span className="text-muted font-normal tabular-nums">
              ({data.total.toLocaleString()})
            </span>
          ) : null}
        </h2>
        <div className="relative sm:w-72">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <Input
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setLimit(PAGE)
            }}
            placeholder="Find an artist you own..."
            className="pl-8"
            aria-label="Find an artist"
          />
        </div>
      </div>

      {!query && (
        <nav aria-label="Jump to letter" className="flex flex-wrap gap-1">
          <LetterButton active={!letter} onClick={() => setLetter(undefined)} label="All" />
          {LETTERS.map((l) => (
            <LetterButton
              key={l}
              active={letter === l}
              onClick={() => {
                setLetter(l)
                setLimit(PAGE)
              }}
              label={l}
            />
          ))}
        </nav>
      )}

      {isLoading ? (
        <Loading />
      ) : !data?.items.length ? (
        <p className="text-sm text-muted">No artists match.</p>
      ) : (
        <ul
          className={`grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-3 ${isFetching ? 'opacity-70' : ''}`}
        >
          {data.items.map((a) => {
            const card = (
              <>
                <div className="aspect-square w-full rounded-lg overflow-hidden bg-bg">
                  <ArtistThumb name={a.name} imageUrl={a.imageUrl} fill className="w-full h-full" />
                </div>
                <p className="mt-1.5 text-sm text-text truncate">{a.name}</p>
                <p className="text-[11px] text-muted truncate">
                  {a.albumCount} {a.albumCount === 1 ? 'album' : 'albums'}
                  {a.genres[0] ? ` · ${a.genres[0]}` : ''}
                </p>
              </>
            )
            return (
              <li key={a.key} className="min-w-0">
                <Link
                  to={`/requests/artist/${a.mbid ?? `name:${encodeURIComponent(a.name)}`}`}
                  className="block hover:opacity-90"
                >
                  {card}
                </Link>
              </li>
            )
          })}
        </ul>
      )}
      {data && data.total > limit && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
            Show More
          </Button>
        </div>
      )}
    </section>
  )
}

function LetterButton({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`min-w-7 h-7 px-1.5 rounded text-xs transition-colors ${
        active ? 'bg-accent text-accent-fg' : 'text-muted hover:text-text hover:bg-surface'
      }`}
    >
      {label}
    </button>
  )
}
