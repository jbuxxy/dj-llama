// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/web/lib/api', () => ({
  completeSetup: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      public data: unknown,
    ) {
      super('Missing required fields')
    }
  },
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

import { toast } from 'sonner'
import { ApiError, completeSetup } from '@/web/lib/api'
import { SetupWizard } from '@/web/pages/setup'

const mockCompleteSetup = vi.mocked(completeSetup)
const mockToastError = vi.mocked(toast.error)

describe('SetupWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function renderSetupWizard() {
    return render(<SetupWizard onComplete={vi.fn()} />)
  }

  async function continuePastDownloads() {
    await screen.findByText('Downloads')
    fireEvent.click(screen.getByRole('button', { name: /continue/i }))
  }

  it('explains the built-in downloader, which needs no details, then moves to AI setup', async () => {
    renderSetupWizard()
    await screen.findByText(/finds, tags and files music/)
    // Lidarr is only an optional import, closed until ticked.
    expect(screen.queryByLabelText('Lidarr URL')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/Coming from Lidarr/))
    expect(screen.getByLabelText('Lidarr URL')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/Coming from Lidarr/))
    await continuePastDownloads()
    await screen.findByText('AI Provider')
  })

  it('surfaces the backend error (and missing fields) when setup completion fails', async () => {
    mockCompleteSetup.mockRejectedValueOnce(
      new ApiError(400, { error: 'Missing required fields', fields: ['aiModel'] }),
    )
    renderSetupWizard()

    await continuePastDownloads()
    await screen.findByText('AI Provider')
    fireEvent.click(screen.getByRole('button', { name: /skip for now/i }))

    fireEvent.click(await screen.findByRole('button', { name: /Start Digging/i }))

    await vi.waitFor(() => expect(mockToastError).toHaveBeenCalled())
    expect(mockToastError).toHaveBeenCalledWith('Missing required fields: aiModel')
  })
})
