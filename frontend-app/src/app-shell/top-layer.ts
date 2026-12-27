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
  // The sign-in has no page behind it to return to.
  '[aria-modal="true"]:not(#prks-sign-in)',
  'details[data-prks-escape-closes][open]',
  '.pdf-annotation-popup',
]

/** Layers only where they cover the page. */
const SMALL_SCREEN_LAYERS = [
  'body.prks-overlay-open.prks-right-panel-open #right-panel',
  'body.prks-overlay-open.prks-sidebar-open #sidebar',
  '.pdf-annotation-drawer[role="dialog"]',
]

const NOTES_DRAWER = '.prks-tile--main .work-workspace--notes-drawer:not(.work-workspace--notes-collapsed)'

function firstShown(selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (!el.closest('[hidden], .hidden, [inert]')) return el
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

export function registerTopLayerBridge(target: Pick<Window, 'prksTopLayer' | 'prksCloseTopLayer'>): void {
  target.prksTopLayer = topLayer
  target.prksCloseTopLayer = closeTopLayer
}
