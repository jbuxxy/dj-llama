import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { queryKeys } from '@/web/lib/query-keys'
import { getStrandedRequests, handOverStrandedRequests } from '../../lib/api'
import { ConfirmDialog } from '../confirm-dialog'
import { Button } from '../ui/button'
import { Card, CardContent } from '../ui/card'

/**
 * Admin-only. Requests an older download engine (Lidarr) took and never
 * finished would sit "Requested" forever; this offers to hand them to the
 * downloader. Hidden when there are none.
 */
export function StrandedHandover() {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const { data } = useQuery({
    queryKey: queryKeys.requests.stranded,
    queryFn: getStrandedRequests,
    refetchInterval: (q) => (q.state.data?.handingOver ? 5000 : false),
  })
  const handOver = useMutation({
    mutationFn: handOverStrandedRequests,
    onSuccess: (res) => {
      toast.success(`Handing ${res.handingOver} requests to the downloader`)
      queryClient.invalidateQueries({ queryKey: queryKeys.requests.all })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Couldn't hand them over"),
  })

  const count = data?.count ?? 0
  if (count === 0) return null
  const busy = data?.handingOver || handOver.isPending

  return (
    <Card>
      <CardContent className="p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex gap-3 min-w-0">
          <ArrowRightLeft size={18} className="text-accent shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-text">
              {count} older {count === 1 ? 'request' : 'requests'} never arrived
            </p>
            <p className="text-xs text-muted mt-0.5">
              These were sent to Lidarr before DJ Llama did its own downloading. Nothing will finish
              them unless they're handed to the downloader.
            </p>
          </div>
        </div>
        <Button size="sm" className="shrink-0" onClick={() => setConfirming(true)} disabled={busy}>
          {busy ? 'Handing over...' : 'Hand to Downloader'}
        </Button>
      </CardContent>
      {confirming && (
        <ConfirmDialog
          title={`Hand ${count} requests to the downloader?`}
          message="Each one is searched for again from the start. Songs you already have are skipped, so nothing is downloaded twice."
          confirmLabel="Hand Over"
          onConfirm={() => {
            setConfirming(false)
            handOver.mutate()
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </Card>
  )
}
