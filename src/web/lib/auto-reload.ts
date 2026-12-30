import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { GIT_SHA } from '@/version'
import { queryClient } from './query-client'

// A page left open keeps running the old code after a deploy, against a server
// that has moved on. The server names its build each time the live connection
// opens (a deploy always drops it); when that isn't this page's build, the page
// reloads itself -- but never while it would interrupt something.

const RETRY_MS = 5_000
const RELOADED_FOR = 'djllama-reloaded-for'

let holds = 0
let edited = false
let timer: ReturnType<typeof setInterval> | null = null

/** Keeps the page from reloading (music playing, say) until released. */
export function holdReload(): () => void {
  holds++
  let released = false
  return () => {
    if (!released) holds--
    released = true
  }
}

function busy(): boolean {
  return (
    holds > 0 ||
    edited ||
    queryClient.isMutating() > 0 ||
    document.querySelector('[role="dialog"]') !== null
  )
}

/** One reload per build: a stale copy served from somewhere must not loop. */
function firstReloadFor(build: string): boolean {
  try {
    if (window.sessionStorage.getItem(RELOADED_FOR) === build) return false
    window.sessionStorage.setItem(RELOADED_FOR, build)
    return true
  } catch {
    return false
  }
}

export function onServerBuild(
  build: string,
  reload: () => void = () => window.location.reload(),
): void {
  if (timer) clearInterval(timer)
  timer = null
  if (build === GIT_SHA) return
  const attempt = () => {
    if (busy()) return false
    if (timer) clearInterval(timer)
    timer = null
    if (firstReloadFor(build)) reload()
    return true
  }
  if (!attempt()) timer = setInterval(attempt, RETRY_MS)
}

/** Anything typed or ticked counts as unfinished until the person leaves the page it's on. */
export function useAutoReload(playing: boolean): void {
  const { pathname } = useLocation()

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on every page change
  useEffect(() => {
    edited = false
  }, [pathname])

  useEffect(() => {
    const onInput = () => {
      edited = true
    }
    document.addEventListener('input', onInput, true)
    return () => document.removeEventListener('input', onInput, true)
  }, [])

  useEffect(() => (playing ? holdReload() : undefined), [playing])
}
