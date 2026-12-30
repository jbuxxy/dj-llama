import { useEffect, useRef, useState } from 'react'

type SSEHandlers = {
  /** Called for every message, in order -- never coalesced. */
  onMessage: (data: unknown) => void
  /** Called when the stream re-opens after having dropped. */
  onReconnect?: () => void
}

const REOPEN_MS = 5_000
const REOPEN_MAX_MS = 60_000

/**
 * EventSource wrapper. The browser retries a dropped connection itself, but
 * gives up for good on an HTTP error, such as the proxy's 502 while the server
 * restarts for a deploy -- so a closed one is opened again here. Messages go straight to a callback instead of into
 * React state: storing "the latest message" in state let React batch two
 * events that arrived in the same tick into one render, silently dropping
 * the first (e.g. a playlist-generated right after a library-updated).
 */
export function useSSE(url: string | null, handlers: SSEHandlers) {
  const [connected, setConnected] = useState(false)
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    if (!url) return
    let source: EventSource
    let timer: ReturnType<typeof setTimeout> | undefined
    let wait = REOPEN_MS
    let everOpened = false
    let dropped = false
    const open = () => {
      clearTimeout(timer)
      timer = undefined
      source = new EventSource(url)
      source.onopen = () => {
        setConnected(true)
        if (everOpened && dropped) handlersRef.current.onReconnect?.()
        everOpened = true
        dropped = false
        wait = REOPEN_MS
      }
      source.onmessage = (e) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(e.data as string)
        } catch {
          // Ignore malformed SSE messages (keep-alive pings, partial writes)
          return
        }
        handlersRef.current.onMessage(parsed)
      }
      source.onerror = () => {
        setConnected(false)
        dropped = true
        // 2 = CLOSED: the browser won't retry this one.
        if (source.readyState === 2 && timer === undefined) {
          timer = setTimeout(open, wait)
          wait = Math.min(wait * 2, REOPEN_MAX_MS)
        }
      }
    }
    // Back on screen: don't sit out a long wait.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && timer !== undefined) open()
    }
    document.addEventListener('visibilitychange', onVisible)
    open()
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      clearTimeout(timer)
      source.close()
    }
  }, [url])

  return { connected }
}
