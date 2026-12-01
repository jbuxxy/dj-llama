import type { QualityTierName } from '../../lib/api'

// Three handles on one track -- minimum <= preferred <= maximum -- over the
// four quality tiers. Each handle is a native range input (keyboard and
// screen-reader friendly) stacked over a shared track; only the thumbs take
// pointer events so all three stay draggable.

export const TIERS: Array<{ value: QualityTierName; label: string; detail: string }> = [
  { value: 'standard', label: 'Standard', detail: 'MP3 128 / YouTube' },
  { value: 'high', label: 'High', detail: 'MP3 320 / AAC 256' },
  { value: 'lossless', label: 'Lossless', detail: 'FLAC 16-bit' },
  { value: 'hires', label: 'Hi-Res', detail: 'FLAC 24-bit' },
]

export type QualityValue = {
  minimum: QualityTierName
  preferred: QualityTierName
  maximum: QualityTierName
}

const idx = (t: QualityTierName) => TIERS.findIndex((x) => x.value === t)
const at = (i: number) =>
  (TIERS[Math.max(0, Math.min(TIERS.length - 1, i))] as (typeof TIERS)[number]).value

/** Moves one handle and pushes the others so minimum <= preferred <= maximum always holds. */
export function moveHandle(
  value: QualityValue,
  handle: keyof QualityValue,
  to: number,
): QualityValue {
  let min = idx(value.minimum)
  let pref = idx(value.preferred)
  let max = idx(value.maximum)
  if (handle === 'minimum') {
    min = to
    pref = Math.max(pref, min)
    max = Math.max(max, pref)
  } else if (handle === 'maximum') {
    max = to
    pref = Math.min(pref, max)
    min = Math.min(min, pref)
  } else {
    pref = to
    min = Math.min(min, pref)
    max = Math.max(max, pref)
  }
  return { minimum: at(min), preferred: at(pref), maximum: at(max) }
}

const thumb =
  'pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-2 w-full appearance-none bg-transparent ' +
  '[&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-bg ' +
  '[&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-5 [&::-moz-range-thumb]:w-5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:cursor-pointer [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-bg ' +
  'focus:outline-none focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-accent'

const HANDLES: Array<{ key: keyof QualityValue; label: string; color: string }> = [
  {
    key: 'minimum',
    label: 'Minimum quality',
    color: '[&::-webkit-slider-thumb]:bg-muted [&::-moz-range-thumb]:bg-muted',
  },
  {
    key: 'maximum',
    label: 'Maximum quality',
    color: '[&::-webkit-slider-thumb]:bg-muted [&::-moz-range-thumb]:bg-muted',
  },
  {
    key: 'preferred',
    label: 'Preferred quality',
    color: '[&::-webkit-slider-thumb]:bg-accent [&::-moz-range-thumb]:bg-accent',
  },
]

export function QualitySlider({
  value,
  onChange,
}: {
  value: QualityValue
  onChange: (v: QualityValue) => void
}) {
  const span = TIERS.length - 1
  const left = (idx(value.minimum) / span) * 100
  const right = (idx(value.maximum) / span) * 100
  return (
    <div className="space-y-3">
      <div className="relative h-8">
        <div className="absolute inset-x-2.5 top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-border" />
        <div
          className="absolute top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-accent/40"
          style={{ left: `calc(${left}% * 0.96 + 2%)`, width: `calc(${right - left}% * 0.96)` }}
        />
        {HANDLES.map((h) => (
          <input
            key={h.key}
            type="range"
            min={0}
            max={span}
            step={1}
            value={idx(value[h.key])}
            aria-label={h.label}
            aria-valuetext={TIERS[idx(value[h.key])]?.label}
            onChange={(e) => onChange(moveHandle(value, h.key, Number(e.target.value)))}
            className={`${thumb} ${h.color}`}
          />
        ))}
      </div>
      <div className="grid grid-cols-4 text-center">
        {TIERS.map((t) => {
          const selected = t.value === value.preferred
          const inRange = idx(t.value) >= idx(value.minimum) && idx(t.value) <= idx(value.maximum)
          return (
            <div key={t.value} className={inRange ? 'text-text' : 'text-muted/60'}>
              <p className={`text-xs ${selected ? 'font-semibold text-accent' : ''}`}>{t.label}</p>
              <p className="text-[11px] text-muted">{t.detail}</p>
            </div>
          )
        })}
      </div>
      <p className="text-xs text-muted">
        Aims for <span className="text-accent">{TIERS[idx(value.preferred)]?.label}</span>, may go
        up to {TIERS[idx(value.maximum)]?.label}, never below {TIERS[idx(value.minimum)]?.label}.
      </p>
    </div>
  )
}
