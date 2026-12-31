import { asParagraph } from './model'

/**
 * Puts a paragraph at the cursor of a text field, or at its end where the reader
 * never placed one. Answers where it went, 'full' over the limit of the field,
 * and '' while the field takes no text.
 */
export function insertIntoField(
  element: HTMLTextAreaElement, paragraph: string, placed: boolean, openEnd: boolean,
): 'caret' | 'end' | 'full' | '' {
  if (!element.isConnected || element.disabled || element.readOnly) return ''
  const { value, maxLength } = element
  const at = placed ? element.selectionEnd : value.length
  const text = asParagraph(value.slice(0, at), paragraph, value.slice(at), openEnd)
  if (maxLength >= 0 && value.length + text.length > maxLength) return 'full'
  element.focus()
  element.setSelectionRange(at, at)
  // Only an edit command goes into the undo history of the field.
  if (typeof document.execCommand !== 'function' || !document.execCommand('insertText', false, text)) {
    element.setRangeText(text, at, at, 'end')
    element.dispatchEvent(new Event('input', { bubbles: true }))
  }
  // A finger that chooses highlights goes on: focus would keep the keyboard up.
  if (window.matchMedia?.('(pointer: coarse)').matches) element.blur()
  return placed ? 'caret' : 'end'
}
