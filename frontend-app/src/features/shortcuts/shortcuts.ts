import { ref } from 'vue'

const STORAGE_KEY = 'prks.ui.singleKeyShortcuts'

export const SHORTCUTS_DIALOG_ID = 'shortcuts-modal'

function stored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

/** Whether "/", "?" and the "S" of the PDF reader act. A person who dictates or uses switches can turn them off (WCAG 2.1.4). */
export const singleKeyShortcuts = ref(stored())

export function setSingleKeyShortcuts(on: boolean): void {
  singleKeyShortcuts.value = on
  try {
    localStorage.setItem(STORAGE_KEY, on ? '1' : '0')
  } catch {
    /* The choice then lasts for this page. */
  }
}

const TYPING = 'input, textarea, select, .CodeMirror, .EasyMDEContainer, [data-prks-role="pdf-viewer"]'

function keyBelongsElsewhere(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || !!target.closest(TYPING)
}

function dialogOpen(): boolean {
  if (window.prksAnyModalOpen?.()) return true
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).some(el => !el.closest('.hidden, [hidden]'))
}

/** No text field, note, PDF or dialog takes the key. */
export function pageHasKeyboard(target: EventTarget | null): boolean {
  return !keyBelongsElsewhere(target) && !dialogOpen()
}

/** The first filter in use on the focused pane's page. */
export function pageFilter(): HTMLInputElement | null {
  const owner = window.prksGetFocusedTabContext?.() as { root?: Element | null } | null | undefined
  const fields = owner?.root?.querySelectorAll<HTMLInputElement>('input[type="search"], input[data-prks-page-filter]')
  return Array.from(fields ?? []).find(el => !el.disabled && !el.closest('[inert]') && el.checkVisibility()) ?? null
}

/* `key` alone names the shortcut: many layouts type "/" and "?" with Shift. */
export function onShortcutKey(event: KeyboardEvent): void {
  if (event.key !== '/' && event.key !== '?') return
  if (event.defaultPrevented || event.isComposing || event.repeat) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (!pageHasKeyboard(event.target) || !singleKeyShortcuts.value) return
  if (event.key === '?') {
    event.preventDefault()
    window.openModal?.(SHORTCUTS_DIALOG_ID)
    return
  }
  const field = pageFilter()
  if (!field) return
  event.preventDefault()
  field.focus()
  field.select()
}
