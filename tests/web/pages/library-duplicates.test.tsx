// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LibraryPage } from '@/web/pages/library'

// Rendering these cards can take over a second on a busy machine, longer than
// the default wait.
configure({ asyncUtilTimeout: 10_000 })
vi.setConfig({ testTimeout: 30_000 })

const copy = (id: number, albumTitle: string, onAlbum: boolean) => ({
  id,
  path: `/m/${albumTitle}/${id}.mp3`,
  title: 'Song 2',
  artistName: 'Blur',
  albumTitle,
  albumArtist: 'Blur',
  folder: `/m/${albumTitle}`,
  year: 1997,
  trackNumber: 2,
  discNumber: 1,
  durationMs: 120_000,
  codec: 'mp3',
  bitrateKbps: 320,
  qualityTier: 'high',
  onAlbum,
  folderCount: onAlbum ? 14 : 1,
  playlists: [],
})
const set = {
  id: 'a'.repeat(20),
  title: 'Song 2',
  artistName: 'Blur',
  copies: [copy(1, 'Blur', true), copy(2, 'Best Of', true), copy(3, 'Song 2 Single', false)],
  masterId: 1,
  removeIds: [3],
  mayDiffer: false,
}
let isAdmin = true
let sets = [set]
let posts: Array<{ url: string; body: unknown }> = []

beforeEach(() => {
  isAdmin = true
  sets = [set]
  posts = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(String(init.body)) })
      if (url.includes('/duplicates/preview'))
        return json({
          items: [
            {
              setId: set.id,
              title: 'Song 2',
              master: set.copies[0],
              removed: [set.copies[2]],
              gaps: [],
              lowerQuality: false,
              swapFrom: null,
            },
          ],
          playlists: [{ user: 'jo', title: 'Road trip', songs: 1 }],
          unreadable: [],
          unlinkedUsers: 19,
        })
      if (url.includes('/duplicates/resolve') || url.includes('/duplicates/job'))
        return json({ running: false, total: 0, results: [] })
      if (url.includes('/library/duplicates'))
        return json({
          items: sets,
          total: sets.length,
          counts: { leftovers: 1, albums: 0, ignored: 0 },
          playlistsReady: true,
        })
      if (url.includes('/library/incomplete'))
        return json({
          items: [
            {
              key: 'd:1',
              title: 'Parklife',
              artistName: 'Blur',
              coverUrl: null,
              coverSongId: 5,
              have: 1,
              total: 2,
              missing: [{ disc: 1, track: 2, title: 'Badhead' }],
              downloading: false,
            },
          ],
          total: 1,
        })
      if (url.includes('/library/browse/artists')) return json({ items: [], total: 0 })
      if (url.includes('/library/browse/recent')) return json([])
      if (url.includes('/library/browse/summary'))
        return json({ artists: 1, albums: 1, tracks: 1, addedThisWeek: 0, qualityBreakdown: [] })
      return json({ id: 1, username: 'jo', isAdmin })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const show = (tab = 'duplicates') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[`/library?tab=${tab}`]}>
        <LibraryPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('removes nothing until the review is confirmed', async () => {
  show()
  fireEvent.click(await screen.findByLabelText('Select Song 2'))
  fireEvent.click(screen.getByRole('button', { name: 'Review 1 song' }))
  expect(await screen.findByText('Road trip (jo): 1 song')).toBeTruthy()
  expect(screen.getByText(/19 people on your server/)).toBeTruthy()
  expect(posts.some((p) => p.url.includes('/resolve'))).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Move 1 file to trash' }))
  await waitFor(() =>
    expect(posts.find((p) => p.url.includes('/resolve'))?.body).toEqual({
      decisions: [{ setId: set.id, masterId: 1, removeIds: [3] }],
      allowUnreadable: false,
    }),
  )
})

it('says when a better-sounding single takes the album copy’s place', async () => {
  const single = { ...copy(5, 'Beetlebum Single', false), title: 'Beetlebum' }
  const album = { ...copy(4, 'Blur', true), title: 'Beetlebum', qualityTier: 'standard' }
  const better = { ...set, id: 'b'.repeat(20), title: 'Beetlebum', copies: [album, single] }
  sets = [set, { ...better, masterId: 4, removeIds: [5] }]
  show()
  fireEvent.click(await screen.findByLabelText('Select all 2 marked on this page'))
  expect(screen.getByRole('button', { name: 'Review 2 songs' })).toBeTruthy()
  expect(screen.getAllByText(/The single sounds better, so its audio takes/)).toHaveLength(1)
  fireEvent.click(screen.getByLabelText('Remove the copy from Beetlebum Single'))
  expect(screen.getByText(/Tick Remove on a copy to select this song/)).toBeTruthy()
  expect((screen.getByLabelText('Select Beetlebum') as HTMLInputElement).disabled).toBe(true)
})

it("shows each copy's cover and song title", async () => {
  const { container } = show()
  expect(await screen.findAllByText('2. Song 2')).toHaveLength(2)
  const covers = [...container.querySelectorAll('img')].map((i) => i.getAttribute('src'))
  expect(covers).toEqual([1, 2, 3].map((id) => `/api/v1/library/duplicates/cover/${id}`))
})

it('makes an album the master for its songs', async () => {
  show()
  // By text: a role lookup over all these cards takes seconds in jsdom.
  const buttons = await screen.findAllByText('Use this album as master')
  fireEvent.click(buttons[1] as HTMLElement)
  expect(await screen.findByText(/is the master for every song on it/)).toBeTruthy()
  const radio = (await screen.findByLabelText(
    'Keep the copy from Best Of as master',
  )) as HTMLInputElement
  await waitFor(() => expect(radio.checked).toBe(true))
  // The other full album keeps its song unless ticked by hand.
  expect((screen.getByLabelText('Remove the copy from Blur') as HTMLInputElement).checked).toBe(
    false,
  )
  expect(
    (screen.getByLabelText('Remove the copy from Song 2 Single') as HTMLInputElement).checked,
  ).toBe(true)
})

it('hides the tab from everyone else', async () => {
  isAdmin = false
  show()
  await screen.findByText('Everything you own, and what was added lately.')
  expect(screen.queryByRole('button', { name: 'Duplicates' })).toBeNull()
})

it('lists incomplete albums and fetches the rest on request', async () => {
  const { container } = show('incomplete')
  expect(await screen.findByText('Missing: 2. Badhead')).toBeTruthy()
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    '/api/v1/library/duplicates/cover/5',
  )
  expect(posts).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Get missing songs for Parklife' }))
  await waitFor(() => expect(posts[0]?.body).toEqual({ key: 'd:1' }))
})
