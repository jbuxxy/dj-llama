import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock, Send } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { askPlaylistDownloads, getPlaylistDownloadApproval } from '../lib/api'
import { Button } from './ui/button'

/**
 * For members: whether an admin has OK'd downloading this playlist's missing
 * songs. Nothing shows once it's approved (or for people who skip approval).
 */
export function PlaylistDownloadApproval({ playlistId }: { playlistId: number }) {
  const qc = useQueryClient()
  const [asking, setAsking] = useState(false)
  const { data } = useQuery({
    queryKey: ['playlists', playlistId, 'download-approval'],
    queryFn: () => getPlaylistDownloadApproval(playlistId),
  })
  const state = data?.state
  if (!state || state === 'approved') return null

  async function ask() {
    setAsking(true)
    try {
      await askPlaylistDownloads(playlistId)
      toast.success('Sent to an admin for approval')
      await qc.invalidateQueries({ queryKey: ['playlists', playlistId, 'download-approval'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send the request')
    } finally {
      setAsking(false)
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-3">
      <p className="text-sm text-muted flex items-center gap-2 min-w-0">
        {state === 'waiting' ? (
          <>
            <Clock size={14} className="shrink-0" aria-hidden="true" />
            Waiting for an admin to OK downloading the missing songs.
          </>
        ) : state === 'declined' ? (
          'An admin declined downloading the missing songs.'
        ) : (
          'The missing songs need an admin’s OK before they download.'
        )}
      </p>
      {state !== 'waiting' && (
        <Button size="sm" variant="outline" onClick={ask} disabled={asking} className="shrink-0">
          <Send size={14} aria-hidden="true" />
          {state === 'declined' ? 'Ask Again' : 'Ask'}
        </Button>
      )}
    </div>
  )
}
