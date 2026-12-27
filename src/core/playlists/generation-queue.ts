// Every playlist generation -- Generate button, cron schedule, seasonal tick,
// library-webhook re-sync -- goes through one server-wide queue, one at a
// time. Running them concurrently (e.g. tapping Generate on every imported
// playlist) overloaded Plex: its track search timed out en masse, so tracks
// that are actually in the library were recorded as missing with
// reason 'search_error'. A playlist already waiting in the queue isn't queued
// a second time; the caller just gets the pending run.
//
// A playlist that's turned off only runs when a person asks for it. That's
// checked as a run starts, not as it's queued: it may be turned off while it
// waits, and a schedule or a finished download can hold on to it for a while.

export type GenerationRunOptions = {
  /** Someone tapped Generate: runs even when the playlist is turned off. */
  manual?: boolean
  /** A re-sync after a download: doesn't hold new downloads. */
  resync?: boolean
}

export function createGenerationQueue(deps: {
  generate: (playlistId: number) => Promise<void>
  isEnabled: (playlistId: number) => Promise<boolean>
}) {
  let tail: Promise<unknown> = Promise.resolve()
  const waiting = new Map<number, { run: Promise<void>; manual: boolean }>()
  // Runs waiting or in progress, so a newly queued one knows its place in line.
  let depth = 0
  // Runs that hold new downloads (scheduled and manual ones). Post-import
  // re-syncs don't: they're already paced, and holding during them starved the
  // downloader (each import queued re-syncs, which paused the next import).
  let holds = 0

  return {
    depth: () => depth,
    holdsDownloads: () => holds > 0,
    isWaiting: (playlistId: number) => waiting.has(playlistId),

    run(playlistId: number, opts: GenerationRunOptions = {}): Promise<void> {
      const pending = waiting.get(playlistId)
      if (pending) {
        if (opts.manual) pending.manual = true
        return pending.run
      }
      depth++
      const hold = !opts.resync
      if (hold) holds++
      const entry = { run: Promise.resolve(), manual: opts.manual === true }
      entry.run = tail
        .then(async () => {
          // Leaves the queue map when it starts, so a Generate tapped mid-run
          // queues a fresh run after this one instead of being swallowed by it.
          waiting.delete(playlistId)
          if (!entry.manual && !(await deps.isEnabled(playlistId))) return
          await deps.generate(playlistId)
        })
        .finally(() => {
          depth--
          if (hold) holds--
        })
      waiting.set(playlistId, entry)
      tail = entry.run.catch(() => undefined)
      return entry.run
    },

    /** Runs `fn` in the queue: no playlist regenerates meanwhile. */
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn)
      tail = run.catch(() => undefined)
      return run
    },
  }
}
