import { nextTick } from 'vue'
import { keepInView } from './keep-in-view'

/** Both sync entry points should land on the changes, even when Settings
 * last showed a different category or Performance fills the first screen. */
export async function openSyncDiagnostics(): Promise<void> {
  const previouslyLoaded = window.__prksPerformanceDiagnosticsRequested
  window.openModal?.('settings-modal')
  const tab = document.querySelector<HTMLElement>('[data-prks-settings-category="diagnostics"]')
  if (!tab) return
  tab.click()
  await nextTick()
  const heading = document.getElementById('prks-settings-offline-heading')
  if (!heading || heading.closest('[hidden], [inert]')) return
  heading.focus({ preventScroll: true })
  // Performance and sync both fill in later: a first scroll can be clamped while the queue is
  // empty, or moved when the report arrives.
  keepInView(heading, document.getElementById('prks-settings-panel-diagnostics'), 'start')
  // Initial activation already requested the list. Reopening via a cue must
  // also reflect operations added since the first visit to Diagnostics.
  if (previouslyLoaded) await window.prksLoadOfflineCacheStatus?.()
}
