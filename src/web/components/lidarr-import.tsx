import { useQuery } from '@tanstack/react-query'
import { ArrowRightLeft } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  getLidarrImportStatus,
  type LidarrConnection,
  type LidarrImportPreview,
  previewLidarrImport,
  startLidarrImport,
} from '../lib/api'
import { ConfirmDialog } from './confirm-dialog'
import { Field } from './field'
import { Button } from './ui/button'
import { Input } from './ui/input'

/**
 * Moving from Lidarr: what it was waiting for becomes DJ Llama's own records.
 * Its wanted (monitored, missing) albums are requested and downloaded by the
 * built-in downloader. Artists aren't followed: that's a choice made per
 * artist in DJ Llama. The URL
 * and key are only used for this; nothing from Lidarr is kept.
 *
 * mode 'setup': check only; the wizard runs the import once setup finishes
 * (onReady hands it the connection). mode 'settings': imports right here.
 */
export function LidarrImport({
  mode,
  onReady,
}: {
  mode: 'setup' | 'settings'
  onReady?: (conn: LidarrConnection | null) => void
}) {
  const [url, setUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [checking, setChecking] = useState(false)
  const [preview, setPreview] = useState<LidarrImportPreview | null>(null)
  const [confirming, setConfirming] = useState(false)
  // Bumped after starting an import so the status below refetches.
  const [started, setStarted] = useState(0)

  async function check() {
    setChecking(true)
    setPreview(null)
    onReady?.(null)
    try {
      const p = await previewLidarrImport({ url, apiKey })
      setPreview(p)
      onReady?.({ url, apiKey })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't reach Lidarr")
    } finally {
      setChecking(false)
    }
  }

  async function runImport() {
    setConfirming(false)
    try {
      await startLidarrImport({ url, apiKey })
      toast.success('Importing from Lidarr -- follow along in the activity panel')
      setStarted((n) => n + 1)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't start the import")
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Lidarr URL" id="lidarr-import-url">
          <Input
            id="lidarr-import-url"
            type="url"
            placeholder="http://lidarr:8686"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              setPreview(null)
            }}
          />
        </Field>
        <Field label="Lidarr API Key" id="lidarr-import-key">
          <Input
            id="lidarr-import-key"
            type="password"
            placeholder="Settings > General in Lidarr"
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value)
              setPreview(null)
            }}
          />
        </Field>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={check} disabled={!url || !apiKey || checking}>
          {checking ? 'Checking...' : 'Check'}
        </Button>
        {mode === 'settings' && preview && preview.toFetch > 0 && (
          <Button size="sm" onClick={() => setConfirming(true)}>
            <ArrowRightLeft size={14} aria-hidden="true" />
            Import
          </Button>
        )}
      </div>

      {preview && (
        <ul className="text-sm text-text space-y-1">
          <li>
            <strong>{preview.toFetch}</strong> wanted album{preview.toFetch === 1 ? '' : 's'} to
            download
            {preview.owned + preview.alreadyRequested > 0 && (
              <span className="text-muted">
                {' '}
                ({preview.owned} already in your library, {preview.alreadyRequested} already
                requested)
              </span>
            )}
          </li>
          {mode === 'setup' && (
            <li className="text-muted">
              These are brought over when you finish setup. Albums the music catalog doesn't list
              are skipped.
            </li>
          )}
        </ul>
      )}

      {mode === 'settings' && <ImportStatus refreshKey={started} />}

      {confirming && preview && (
        <ConfirmDialog
          title={`Download ${preview.toFetch} albums Lidarr was missing?`}
          message="Each album is looked up in the music catalog and downloaded; songs you already have are skipped. No artists are followed."
          confirmLabel="Import"
          onConfirm={runImport}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  )
}

/** The running or last import (Settings only: needs the query client). */
function ImportStatus({ refreshKey }: { refreshKey: number }) {
  const status = useQuery({
    queryKey: ['lidarr-import-status', refreshKey],
    queryFn: getLidarrImportStatus,
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  })
  const data = status.data
  if (!data) return null
  if (data.running) return <p className="text-xs text-muted">Importing from Lidarr...</p>
  if (data.error) return <p className="text-xs text-reject">Last import failed: {data.error}</p>
  const r = data.result
  if (!r) return null
  return (
    <p className="text-xs text-muted">
      Last import: {r.requested} albums requested
      {!!r.uncatalogued &&
        ` (${r.uncatalogued} no catalog lists, searched for on Soulseek and Usenet by name${
          r.uncataloguedExamples?.length
            ? `, e.g. ${r.uncataloguedExamples.slice(0, 3).join('; ')}`
            : ''
        })`}
      {r.notFound > 0 && `, ${r.notFound} couldn't be requested`}
      {r.notFoundExamples.length > 0 && ` (e.g. ${r.notFoundExamples.slice(0, 3).join('; ')})`}.
    </p>
  )
}
