import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { signOutThisBrowser } from './account'

describe('signOutThisBrowser', () => {
  const reload = vi.fn()
  const signOut = vi.fn(async () => undefined)

  beforeEach(() => {
    vi.stubGlobal('location', { ...window.location, reload })
    window.prksBrowserScope = { signOut } as unknown as typeof window.prksBrowserScope
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    reload.mockReset()
    signOut.mockClear()
    delete window.prksBrowserScope
    delete window.prksWorkspaceLeaveAll
  })

  it('keeps the session when an open tab refuses to leave', async () => {
    window.prksWorkspaceLeaveAll = vi.fn(async () => false)
    await expect(signOutThisBrowser()).resolves.toBe(false)
    expect(signOut).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('signs out inside the approved leave, then reloads', async () => {
    window.prksWorkspaceLeaveAll = vi.fn(async (commit: () => Promise<boolean>) => commit())
    await expect(signOutThisBrowser()).resolves.toBe(true)
    expect(window.prksWorkspaceLeaveAll).toHaveBeenCalledTimes(1)
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reports a failed sign-out and stays on the page', async () => {
    signOut.mockRejectedValueOnce(new Error('offline'))
    window.prksWorkspaceLeaveAll = vi.fn(async (commit: () => Promise<boolean>) => commit())
    await expect(signOutThisBrowser()).rejects.toThrow('offline')
    expect(reload).not.toHaveBeenCalled()
  })
})
