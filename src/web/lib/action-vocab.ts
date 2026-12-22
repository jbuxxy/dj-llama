import {
  CalendarClock,
  Check,
  CopyPlus,
  Download,
  type LucideIcon,
  Mic,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react'

// One name + one icon per action, app-wide. Buttons and menu items read
// their label/icon from here so the same action can't drift into a
// different word or glyph on another page (it used to: Play meant
// "Generate", Copy meant "Duplicate to Plexamp", Radio meant "Fix live
// tracks"). Play is reserved for audio playback only.
export const ACTIONS = {
  generate: { label: 'Generate', icon: RefreshCw },
  pushToPlex: { label: 'Push to Plex', icon: Upload },
  saveCopy: { label: 'Save Copy to Plex', icon: CopyPlus },
  replaceLive: { label: 'Replace Live Versions', icon: Wand2 },
  edit: { label: 'Edit', icon: Pencil },
  schedule: { label: 'Sync Settings', icon: CalendarClock },
  download: { label: 'Download', icon: Download },
  delete: { label: 'Delete', icon: Trash2 },
  reject: { label: 'Reject', icon: X },
  approve: { label: 'Approve', icon: Check },
  request: { label: 'Request', icon: Plus },
  create: { label: 'New Playlist', icon: Plus },
  runScan: { label: 'Run Scan', icon: Radar },
  identifySong: { label: 'Identify Song', icon: Mic },
  retry: { label: 'Retry', icon: RotateCcw },
  refresh: { label: 'Refresh', icon: RefreshCw },
} as const satisfies Record<string, { label: string; icon: LucideIcon }>

export type ActionKey = keyof typeof ACTIONS
