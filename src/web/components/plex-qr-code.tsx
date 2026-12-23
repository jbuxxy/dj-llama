import { useEffect, useState } from 'react'
import { Button } from './ui/button'

/** Opens this page's Plex sign-in on the phone that scans it. onRenew: the last code is used up. */
export function PlexQrCode({ url, onRenew }: { url?: string; onRenew?: () => void }) {
  const [svg, setSvg] = useState<string | null>(null)

  useEffect(() => {
    setSvg(null)
    if (!url) return
    let live = true
    import('qrcode')
      .then((qr) => qr.default.toString(url, { type: 'svg', margin: 2 }))
      .then((text) => live && setSvg(text))
      .catch(() => {}) // the button beside it still works
    return () => {
      live = false
    }
  }, [url])

  return (
    <div className="grid size-56 place-items-center overflow-hidden rounded-lg border border-border">
      {url && svg ? (
        <img
          src={`data:image/svg+xml,${encodeURIComponent(svg)}`}
          alt="QR code that opens Plex sign-in on your phone"
          className="size-full"
        />
      ) : onRenew && !url ? (
        <Button type="button" variant="outline" onClick={onRenew}>
          Get a New Code
        </Button>
      ) : null}
    </div>
  )
}

/** For a phone that can't scan: the code to type at plex.tv/link. */
export function PlexLinkCode({ code }: { code: string }) {
  return (
    <>
      <p className="text-sm text-muted">
        Or go to{' '}
        <a
          href="https://plex.tv/link"
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent hover:underline"
        >
          plex.tv/link
        </a>{' '}
        and enter
      </p>
      <p className="flex gap-2" data-testid="plex-link-code">
        {[...code].map((ch, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: a code can repeat a character
            key={i}
            className="grid h-12 w-10 place-items-center rounded border border-border bg-bg font-mono text-2xl font-bold text-text"
          >
            {ch}
          </span>
        ))}
      </p>
    </>
  )
}
