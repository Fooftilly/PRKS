import { nextTick, onBeforeUnmount } from 'vue'
import { fieldValue } from './dom'

const LEAVE_MS = 200

/**
 * Whether a list may be browsed from the held choice. A choice that the list
 * lacks filters on its text, so that Enter cannot swap in an unrelated row.
 */
export function inCatalogue(rows: readonly { id?: unknown }[], id: string): boolean {
  return !!id && rows.some((row) => String(row.id) === id)
}

/**
 * The choice of a picker field, held while its text is a query. Typing
 * replaces the text; Escape, or leaving without a pick, puts the choice back.
 *
 * A field left for the dialog's buttons keeps its query: saving must refuse
 * the typed name, never use the old choice in its place.
 */
export function useHeldChoice<T>(inputId: string, options: {
  /** The choice the field shows now, or null while its text is a query. */
  read: () => T | null
  restore: (choice: T) => void
  /** An emptied field gets its choice back too. */
  required?: boolean
  /** True while the focus is on another part of the field. */
  within?: (focused: Element) => boolean
}) {
  let held: T | null = null
  let timer: number | null = null

  function field(): HTMLInputElement | null {
    const el = document.getElementById(inputId)
    return el instanceof HTMLInputElement ? el : null
  }

  function stopTimer(): void {
    if (timer != null) window.clearTimeout(timer)
    timer = null
  }

  /** Selects the choice's text, so that typing replaces it. */
  function select(): void {
    const el = field()
    if (el && document.activeElement === el && options.read()) el.select()
  }

  function onFocus(): void {
    stopTimer()
    held = options.read() ?? held
    select()
  }

  /** A row was picked: the focus stays in the field. */
  function picked(): void {
    held = options.read()
    void nextTick(select)
  }

  function drop(): void {
    stopTimer()
    held = null
  }

  function putBack(): void {
    if (held == null || options.read()) return
    options.restore(held)
    select()
  }

  /** `unpicked` reports a query that no held choice replaces. */
  function onBlur(unpicked: () => void): void {
    stopTimer()
    if (options.read()) return
    if (!options.required && !fieldValue(inputId).trim()) held = null
    if (held == null) {
      unpicked()
      return
    }
    timer = window.setTimeout(() => {
      timer = null
      const focused = document.activeElement
      if (!focused || focused === field() || options.within?.(focused)) return
      if (focused.closest('.modal-footer')) unpicked()
      else putBack()
    }, LEAVE_MS)
  }

  onBeforeUnmount(stopTimer)

  return { onFocus, onBlur, picked, putBack, drop }
}
