import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { queryKeys } from '@/web/lib/query-keys'
import { getLidarrLeftovers, handOverLidarrLeftovers } from '../../lib/api'
import { ConfirmDialog } from '../confirm-dialog'
import { Button } from '../ui/button'
import { Card, CardContent } from '../ui/card'

/**
 * Admin-only. Requests that were sent to Lidarr and never arrived sit
 * "Requested" forever once the built-in downloader is the engine; this
 * offers to hand them over. Hidden while Lidarr is still in use.
 */
export function LidarrHandover() {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const { data } = useQuery({
    queryKey: queryKeys.requests.lidarrLeftovers,
    queryFn: getLidarrLeftovers,
    refetchInterval: (q) => (q.state.data?.handingOver ? 5000 : false),
  })
  const handOver = useMutation({
    mutationFn: handOverLidarrLeftovers,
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
              {count} {count === 1 ? 'request' : 'requests'} still waiting on Lidarr
            </p>
            <p className="text-xs text-muted mt-0.5">
              These were sent to Lidarr before the built-in downloader took over, and never arrived.
              Lidarr is off, so nothing will finish them unless they're handed over.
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
