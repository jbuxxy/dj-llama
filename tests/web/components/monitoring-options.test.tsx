// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render as rtlRender, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { MonitoringOptions as RawMonitoringOptions } from '@/web/components/monitoring-options'

type Who = { isAdmin: boolean; autoApproveRequests?: boolean }
const ADMIN: Who = { isAdmin: true }

function render(ui: ReactElement, who: Who = ADMIN) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  qc.setQueryData(['currentUser'], { id: 1, username: 'u', email: null, ...who })
  return rtlRender(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

function MonitoringOptions(
  props: Omit<Parameters<typeof RawMonitoringOptions>[0], 'artistMbid' | 'artistName'>,
) {
  return <RawMonitoringOptions artistMbid="a" artistName="Artist" {...props} />
}

describe('MonitoringOptions', () => {
  it('renders button and dropdown labels', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Download options' }))

    expect(screen.getByText('Top 3 Albums')).toBeInTheDocument()
    expect(screen.getByText('Choose Albums...')).toBeInTheDocument()
    expect(screen.getByText('Whole Discography...')).toBeInTheDocument()
    expect(screen.getByText('New Releases Only...')).toBeInTheDocument()
    expect(screen.queryByText('None')).not.toBeInTheDocument()
  })

  it('keeps all options enabled when popularAvailable defaults to true', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Download options' }))
    const disabled = screen.getAllByRole('button').filter((b) => (b as HTMLButtonElement).disabled)
    expect(disabled).toHaveLength(0)
  })

  it('disables the Popular option and ignores clicks when popularAvailable is false', () => {
    const onApprove = vi.fn()
    render(
      <MonitoringOptions
        onApprove={onApprove}
        onOpenAlbumPicker={vi.fn()}
        popularAvailable={false}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Download options' }))
    const disabled = screen
      .getAllByRole('menuitem')
      .filter((b) => (b as HTMLButtonElement).disabled)
    expect(disabled).toHaveLength(1)
    // biome-ignore lint/style/noNonNullAssertion: length asserted above
    fireEvent.click(disabled[0]!)
    expect(onApprove).not.toHaveBeenCalled()
  })

  function openMenu() {
    const toggle = screen.getByRole('button', { name: 'Download options' })
    fireEvent.click(toggle)
    return toggle
  }

  it('exposes the dropdown as an ARIA menu with menuitem children', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)
    const toggle = openMenu()
    expect(toggle).toHaveAttribute('aria-haspopup', 'menu')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByRole('menu')
    expect(menu).toBeInTheDocument()
    expect(screen.getAllByRole('menuitem')).toHaveLength(4)
  })

  it('focuses the first menuitem when opened', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)
    openMenu()
    const items = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(items[0])
  })

  it('moves focus with ArrowDown/ArrowUp and wraps around', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)
    openMenu()
    const menu = screen.getByRole('menu')
    const items = screen.getAllByRole('menuitem')

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])

    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[0])

    // ArrowUp from the first item wraps to the last.
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 1])
  })

  it('skips disabled items during arrow navigation', () => {
    render(
      <MonitoringOptions
        onApprove={vi.fn()}
        onOpenAlbumPicker={vi.fn()}
        popularAvailable={false}
      />,
    )
    openMenu()
    const menu = screen.getByRole('menu')
    const items = screen.getAllByRole('menuitem')
    const popularIndex = items.findIndex((b) => (b as HTMLButtonElement).disabled)

    // Walk down to the item just before the disabled one, then once more: focus
    // must land past it, never on the disabled item.
    for (let i = 0; i < popularIndex; i += 1) fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).not.toBe(items[popularIndex])
  })

  it('closes on Escape and returns focus to the toggle', () => {
    render(<MonitoringOptions onApprove={vi.fn()} onOpenAlbumPicker={vi.fn()} />)
    const toggle = openMenu()
    const menu = screen.getByRole('menu')
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(toggle)
  })

  it('asks for confirmation before a whole discography, then approves', () => {
    const onApprove = vi.fn()
    render(<MonitoringOptions onApprove={onApprove} onOpenAlbumPicker={vi.fn()} />)
    openMenu()
    fireEvent.click(screen.getByText('Whole Discography...'))
    expect(onApprove).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start Downloading' }))
    expect(onApprove).toHaveBeenCalledWith('all')
  })

  it('offers members only discography/follow, marked as needing approval', () => {
    const onApprove = vi.fn()
    render(<MonitoringOptions onApprove={onApprove} onOpenAlbumPicker={vi.fn()} />, {
      isAdmin: false,
    })
    openMenu()
    expect(screen.getAllByRole('menuitem')).toHaveLength(2)
    expect(screen.queryByText('Choose Albums...')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('New Releases Only... (needs approval)'))
    fireEvent.click(screen.getByRole('button', { name: 'Send for Approval' }))
    expect(onApprove).toHaveBeenCalledWith('new')
  })
})
