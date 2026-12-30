// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { holdReload, onServerBuild } from '@/web/lib/auto-reload'

const reload = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  reload.mockClear()
  window.sessionStorage.clear()
})
afterEach(() => {
  onServerBuild('dev', reload) // this page's own build: cancels any wait
  document.body.innerHTML = ''
  vi.useRealTimers()
})

it('reloads for a new build, once, and not for its own', () => {
  onServerBuild('dev', reload)
  expect(reload).not.toHaveBeenCalled()
  onServerBuild('new', reload)
  onServerBuild('new', reload)
  expect(reload).toHaveBeenCalledTimes(1)
})

it('waits until music stops and dialogs close', () => {
  const release = holdReload()
  document.body.innerHTML = '<div role="dialog"></div>'
  onServerBuild('new', reload)
  vi.advanceTimersByTime(20_000)
  release()
  vi.advanceTimersByTime(20_000)
  expect(reload).not.toHaveBeenCalled()
  document.body.innerHTML = ''
  vi.advanceTimersByTime(5_000)
  expect(reload).toHaveBeenCalledTimes(1)
})
