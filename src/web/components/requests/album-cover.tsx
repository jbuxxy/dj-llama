import { Disc3 } from 'lucide-react'
import { useState } from 'react'

/** The album's cover, with the disc icon when there isn't one. */
export function AlbumCover({
  url,
  medium,
  large,
}: {
  url?: string
  medium?: boolean
  large?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const size = large ? 'w-20 h-20' : medium ? 'w-14 h-14' : 'w-10 h-10'
  if (!url || failed) {
    return (
      <div className={`${size} rounded bg-bg flex items-center justify-center flex-shrink-0`}>
        <Disc3 size={large ? 32 : 18} className="text-muted" aria-hidden="true" />
      </div>
    )
  }
  return (
    <img
      src={url.replace(/\/600x600/, large ? '/300x300' : '/200x200')}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className={`${size} rounded object-cover flex-shrink-0 bg-bg`}
    />
  )
}
