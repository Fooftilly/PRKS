import { nextTick, ref } from 'vue'
import { activatePerformanceDiagnostics } from '../performance-diagnostics/activation'
import {
  SETTINGS_NARROW_MEDIA_QUERY,
  settingsCategoryId,
  type SettingsCategoryId,
} from './categories'

/**
 * One page-session category. Not per TabContext, not device storage, not
 * the settings API, and not a hash. Main and Secondary share this modal.
 */
export const settingsActiveCategory = ref<SettingsCategoryId>('general')
export const settingsNavOrientation = ref<'vertical' | 'horizontal'>('vertical')
/** Counts Settings modal opens, so a panel can read again on reopen without a category change. */
export const settingsOpenCount = ref(0)
/** Counts Settings modal closes, so what shows only once leaves the page with it. */
export const settingsCloseCount = ref(0)
/** The panels stay mounted while Settings is closed. One that polls does so only while this is true. */
export const settingsOpen = ref(false)

let diagnosticsActivated = false
let orientationMedia: MediaQueryList | null = null
let orientationHandler: (() => void) | null = null

export function readSettingsNavOrientation(): 'vertical' | 'horizontal' {
  try {
    if (typeof window.matchMedia === 'function' && window.matchMedia(SETTINGS_NARROW_MEDIA_QUERY).matches) {
      return 'horizontal'
    }
  } catch {
    /* matchMedia can throw while the viewport is unavailable. */
  }
  return 'vertical'
}

/** Synchronous: opening Settings must correct a stale aria-orientation before it returns. */
export function syncSettingsNavOrientation(): void {
  const next = readSettingsNavOrientation()
  settingsNavOrientation.value = next
  document.querySelectorAll('#prks-settings-nav [role="tablist"]')
    .forEach((list) => list.setAttribute('aria-orientation', next))
}

export function bindSettingsNavOrientation(): void {
  if (orientationMedia || typeof window.matchMedia !== 'function') {
    syncSettingsNavOrientation()
    return
  }
  const media = window.matchMedia(SETTINGS_NARROW_MEDIA_QUERY)
  const onChange = () => {
    syncSettingsNavOrientation()
  }
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', onChange)
  } else if (typeof media.addListener === 'function') {
    media.addListener(onChange)
  }
  orientationMedia = media
  orientationHandler = onChange
  syncSettingsNavOrientation()
}

export function activateSettingsCategory(
  categoryId: string | null | undefined,
  options?: { focusTab?: boolean },
): void {
  const resolved = settingsCategoryId(categoryId)
  settingsActiveCategory.value = resolved
  const tab = document.getElementById('prks-settings-tab-' + resolved)
  if (tab instanceof HTMLElement) {
    if (options?.focusTab) tab.focus()
    // The active tab is bold, so it is wider only after the next render.
    void nextTick(() => {
      if (typeof tab.scrollIntoView !== 'function') return
      try {
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } catch {
        /* A detached tab can reject scrolling. The category still changes. */
      }
    })
  }
  if (resolved === 'diagnostics' && !diagnosticsActivated) {
    diagnosticsActivated = true
    window.__prksPerformanceDiagnosticsRequested = true
    activatePerformanceDiagnostics()
    const load = window.prksLoadOfflineCacheStatus
    if (typeof load === 'function') void load()
  }
}

/** A shared device's sign-out started outside Settings (#1784); the Account section runs it and clears this. */
export const settingsSignOutRequested = ref(false)

export function openSettingsTo(category: SettingsCategoryId): void {
  settingsActiveCategory.value = category
  window.openModal?.('settings-modal')
}

/** Opens Settings on Account and starts the sign-out there, where unsent work is shown first. */
export function openSettingsToSignOut(): void {
  openSettingsTo('account')
  // Set after the open, so the open's reset of a pending question runs first.
  settingsSignOutRequested.value = true
}

export function openSettingsToLastCategory(): void {
  // A request that no Account section took during its own open is not run by a later open.
  settingsSignOutRequested.value = false
  syncSettingsNavOrientation()
  activateSettingsCategory(settingsActiveCategory.value)
  settingsOpenCount.value += 1
  settingsOpen.value = true
}

/** A page that would lose something at a close asks here. It gets the close and calls it after a yes. */
let closeGuard: ((close: () => void) => boolean) | null = null

export function setSettingsCloseGuard(guard: ((close: () => void) => boolean) | null): void {
  closeGuard = guard
}

export function registerSettingsNavigationBridge(target: Window = window): void {
  target.prksOpenSettingsToLastCategory = openSettingsToLastCategory
  target.prksHoldSettingsClose = (close) => closeGuard?.(close) === true
  target.prksSettingsClosed = () => {
    settingsCloseCount.value += 1
    settingsOpen.value = false
  }
  bindSettingsNavOrientation()
  const pending = target.__prksSettingsOpenRequested === true
  if (pending) target.__prksSettingsOpenRequested = false
  const modal = document.getElementById('settings-modal')
  const alreadyOpen = modal != null && !modal.classList.contains('hidden')
  if (pending || alreadyOpen) openSettingsToLastCategory()
}

export function resetSettingsNavigationForTests(): void {
  if (orientationMedia && orientationHandler) {
    if (typeof orientationMedia.removeEventListener === 'function') {
      orientationMedia.removeEventListener('change', orientationHandler)
    } else if (typeof orientationMedia.removeListener === 'function') {
      orientationMedia.removeListener(orientationHandler)
    }
  }
  orientationMedia = null
  orientationHandler = null
  diagnosticsActivated = false
  closeGuard = null
  settingsActiveCategory.value = 'general'
  settingsOpenCount.value = 0
  settingsCloseCount.value = 0
  settingsOpen.value = false
  settingsSignOutRequested.value = false
  settingsNavOrientation.value = 'vertical'
}
