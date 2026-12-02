import type { RequestRecord } from './api'

/** What just happened to a request, in words a listener understands. */
export function requestOutcomeMessage(
  result: Pick<RequestRecord, 'status' | 'kind'> & { reused?: boolean },
): string {
  if (result.reused) {
    return result.status === 'pending' ? 'Already waiting for approval' : 'Already requested'
  }
  if (result.status === 'pending') return 'Sent to an admin for approval'
  if (result.status === 'failed')
    return "Requested, but the download couldn't start. It'll be retried."
  return result.kind === 'artist'
    ? 'Requested. Albums appear in the library as they finish downloading.'
    : "Requested. It'll appear in the library when it finishes downloading."
}
