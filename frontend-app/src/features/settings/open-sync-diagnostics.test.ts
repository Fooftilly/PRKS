import { afterEach, expect, it, vi } from 'vitest'
import { openSyncDiagnostics } from './open-sync-diagnostics'

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('opens the queue at the offline heading and refreshes only on repeat visits', async () => {
  const open = vi.fn()
  const load = vi.fn()
  vi.stubGlobal('openModal', open)
  vi.stubGlobal('prksLoadOfflineCacheStatus', load)
  vi.stubGlobal('__prksPerformanceDiagnosticsRequested', false)
  const tab = document.createElement('button')
  tab.dataset.prksSettingsCategory = 'diagnostics'
  const heading = document.createElement('h5')
  heading.id = 'prks-settings-offline-heading'
  heading.tabIndex = -1
  heading.scrollIntoView = vi.fn()
  document.body.append(tab, heading)
  tab.onclick = () => {
    if (!window.__prksPerformanceDiagnosticsRequested) load()
    window.__prksPerformanceDiagnosticsRequested = true
  }
  await openSyncDiagnostics()
  expect(open).toHaveBeenCalledWith('settings-modal')
  expect(document.activeElement).toBe(heading)
  expect(heading.scrollIntoView).toHaveBeenCalledWith({ block: 'start', inline: 'nearest' })
  expect(load).toHaveBeenCalledTimes(1)
  tab.focus()
  await openSyncDiagnostics()
  expect(load).toHaveBeenCalledTimes(2)
  expect(document.activeElement).toBe(heading)
})
