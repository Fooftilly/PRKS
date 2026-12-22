import { nextTick } from 'vue'

// Performance and sync both populate asynchronously. A first scroll can be
// clamped while the queue is empty, or displaced when the report arrives.
function revealChanges(heading: HTMLElement): void {
  const align = () => heading.scrollIntoView?.({ block: 'start', inline: 'nearest' })
  align()
  const pane = document.getElementById('prks-settings-content')
  const panel = document.getElementById('prks-settings-panel-diagnostics')
  if (!pane || !panel || typeof ResizeObserver !== 'function') return
  let position = pane.scrollTop
  const observer = new ResizeObserver(() => {
    if (document.activeElement !== heading || pane.scrollTop !== position) {
      observer.disconnect()
      return
    }
    align()
    position = pane.scrollTop
  })
  observer.observe(panel)
  heading.addEventListener('blur', () => observer.disconnect(), { once: true })
}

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
  revealChanges(heading)
  // Initial activation already requested the list. Reopening via a cue must
  // also reflect operations added since the first visit to Diagnostics.
  if (previouslyLoaded) await window.prksLoadOfflineCacheStatus?.()
}
