// Downloads that gave up, and "lossless" files that are really re-encoded MP3s.
export type HealthCheckId = 'failed-downloads' | 'fake-lossless' | 'missing-files'

export type HealthCheckSeverity = 'info' | 'warning' | 'error'

export type HealthCheckResult = {
  id: HealthCheckId
  name: string
  description: string
  severity: HealthCheckSeverity
  count: number
  items: HealthCheckItem[]
  fixable: boolean
}

export type HealthCheckItem = {
  artistId: number
  artistName: string
  mbid: string
  detail: string
  /** failed-downloads: the download to retry. */
  downloadId?: number
  /** fake-lossless: the file to replace. */
  trackId?: number
}

export type HealthFixProgress = {
  checkId: HealthCheckId
  total: number
  completed: number
  failed: number
  status: 'running' | 'completed' | 'failed'
  errors: string[]
}

export type LibraryStats = {
  totalArtists: number
  totalAlbums: number
  genreDistribution: Array<{ genre: string; count: number }>
  rootFolders: Array<{ path: string; freeSpace: number }>
}

export type LibraryHealthState = {
  checks: HealthCheckResult[]
  lastStartedAt: Date | null
  lastCompletedAt: Date | null
  lastError: string | null
}
