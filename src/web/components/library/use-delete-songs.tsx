import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { errMsg } from '@/core/validation'
import { deleteSongs } from '../../lib/api'
import { ConfirmDialog } from '../confirm-dialog'
import { songCount } from './song-groups'

type Ask = { ids: number[]; title: string; message: string; confirmLabel: string }

/** Asks first, then deletes songs from the library. Render `dialog` somewhere. */
export function useDeleteSongs(): { ask: (a: Ask) => void; busy: boolean; dialog: ReactNode } {
  const qc = useQueryClient()
  const [asking, setAsking] = useState<Ask | null>(null)
  const remove = useMutation({
    mutationFn: deleteSongs,
    onSuccess: (r) => {
      if (r.removed > 0) toast.success(`${songCount(r.removed)} removed`)
      if (r.failed.length > 0) toast.error(`Couldn't delete ${r.failed.join(', ')}`)
      for (const key of [
        'library-songs',
        'library-gone',
        'library-summary',
        'library-recent',
        'library-artists',
        'duplicates',
        'incomplete-albums',
        'request-artist',
        'request-album',
      ]) {
        void qc.invalidateQueries({ queryKey: [key] })
      }
    },
    onError: (err) => toast.error(errMsg(err)),
  })
  return {
    ask: setAsking,
    busy: remove.isPending,
    dialog: asking && (
      <ConfirmDialog
        title={asking.title}
        message={asking.message}
        confirmLabel={asking.confirmLabel}
        onCancel={() => setAsking(null)}
        onConfirm={() => {
          remove.mutate(asking.ids)
          setAsking(null)
        }}
      />
    ),
  }
}
