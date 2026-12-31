/**
 * What is open on top of the page, for the browser's Back (DESIGN.md "Back").
 *
 * Back does what Escape does for the topmost layer, so each layer keeps one
 * way to close: a form with text asks first, and a list inside a dialog
 * closes before the dialog. `workspace-tabs.js` owns the history and asks here.
 */
const LAYERS = [
  '#prks-modal-unsaved-confirm',
  '#prks-modal-confirm',
  '[data-reka-popper-content-wrapper] [data-state="open"]',
  '#prks-workspace-menu',
  '#prks-folder-nav-panel',
  // Without its "Not now", the sign-in has no page behind it to return to.
  '[aria-modal="true"]:not(#prks-sign-in)',
  '#prks-sign-in:has(#prks-sign-in-later)',
  'details[data-prks-escape-closes][open]',
  '.folder-picker__panel',
  '[role="combobox"][aria-expanded="true"]',
  '.combobox-results.is-open',
  '.prks-doc-type-menu__panel',
  '#prks-hint-popover',
  '#panel-highlights .highlights-panel--field',
  '.work-status-control--open .work-status-control__row',
  '.pdf-annotation-popup',
  '.prks-pdf-toolbar__menu[role="menu"]',
  '.prks-pdf-selection-popup, .prks-pdf-annotation-menu, .prks-pdf-floating-card',
]

/** Layers only where they cover the page. */
const SMALL_SCREEN_LAYERS = [
  'body.prks-overlay-open.prks-right-panel-open #right-panel',
  'body.prks-overlay-open.prks-sidebar-open #sidebar',
  '.pdf-annotation-drawer[role="dialog"]',
  '.prks-pdf-outline',
]

/** Notes stand under a video, not over it. */
const NOTES_DRAWER =
  '.prks-tile--main .work-workspace--notes-drawer:not(.work-workspace--notes-collapsed):not(:has(.work-video-pane))'

/** A closed drawer keeps its content, open disclosures included, outside the window. */
function inClosedDrawer(el: Element): boolean {
  const open = document.body.classList
  if (el.closest('#right-panel') && !open.contains('prks-right-panel-open')) {
    return !!window.prksIsSmallScreen?.() || !!el.closest('.app-container--tiled')
  }
  return !!el.closest('#sidebar') && !open.contains('prks-sidebar-open') && !!window.prksIsSmallScreen?.()
}

function firstShown(selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (!el.closest('[hidden], .hidden, [inert]') && !inClosedDrawer(el)) return el
    }
  }
  return null
}

function notesDrawer(): HTMLElement | null {
  return firstShown([NOTES_DRAWER])
}

export function topLayer(): HTMLElement | null {
  const layer = firstShown(LAYERS)
  if (layer || !window.prksIsSmallScreen?.()) return layer
  return firstShown(SMALL_SCREEN_LAYERS) ?? notesDrawer()
}

/** Asks the topmost layer to close, as Escape does. */
export function closeTopLayer(): void {
  const layer = topLayer()
  if (!layer) return
  if (layer === notesDrawer()) {
    layer.querySelector<HTMLElement>('[data-prks-role="work-notes-collapse-btn"]')?.click()
    return
  }
  const focused = document.activeElement
  const target = layer.contains(focused) && focused?.getAttribute('aria-expanded') === 'true' ? focused : layer
  target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
}

export function registerTopLayerBridge(target: Window & typeof globalThis): void {
  target.prksTopLayer = topLayer
  target.prksCloseTopLayer = closeTopLayer
}
