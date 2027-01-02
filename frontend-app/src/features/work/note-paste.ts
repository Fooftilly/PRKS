import type { NoteText, Position } from '../../note-editor/types'
import { inCodeBlock } from '../../note-markdown/code-blocks'
import { clipboardMarkdown } from './clipboard-markdown'

export type PasteEditor = Pick<NoteText,
  'getCursor' | 'getLine' | 'getSelection' | 'isReadOnly' | 'inCodeSpan' | 'inLink' | 'replaceSelection'>

/** One web address and nothing else. */
function address(text: string): string | null {
  const value = text.trim()
  return /^https?:\/\/[^\s<>]+$/i.test(value) && URL.canParse(value) ? value : null
}

/** Code keeps what is pasted as it is. */
export function inNoteCode(cm: PasteEditor, at: Position): boolean {
  return inCodeBlock((line) => cm.getLine(line), at.line) || cm.inCodeSpan(at)
}

function linked(cm: PasteEditor, link: string): string | null {
  const word = cm.getSelection()
  if (!word.trim() || /[\n[\]\\]/.test(word) || address(word)) return null
  const from = cm.getCursor('from')
  // The selection already is the address of a link, or stands in its text.
  if (/(?:\]\(|<)$/.test(cm.getLine(from.line).slice(0, from.ch))) return null
  if (cm.inLink(from)) return null
  const [, before, text, after] = /^(\s*)(.*?)(\s*)$/.exec(word)!
  return `${before}[${text}](${link.replace(/[()]/g, (sign) => (sign === '(' ? '%28' : '%29'))})${after}`
}

/**
 * Text of several blocks, or of one block that must start a line, stands apart from the text around it.
 * Other text keeps the spaces around it that `plain` has.
 */
function apart(cm: PasteEditor, text: string, plain: string): string {
  if (!/\n|^(?:#{1,6} |- |\d+\. |> |```|---$|\|)/.test(text)) {
    return `${/^[ \t\xa0]/.test(plain) ? ' ' : ''}${text}${/[ \t\xa0]$/.test(plain) ? ' ' : ''}`
  }
  const from = cm.getCursor('from')
  const to = cm.getCursor('to')
  const before = cm.getLine(from.line).slice(0, from.ch).trim() ? '\n\n' : ''
  const after = cm.getLine(to.line).slice(to.ch).trim() ? '\n\n' : ''
  return `${before}${text}${after}`
}

/** Pastes formatted text as Markdown, or an address as a link. False leaves the paste to the editor. */
export function pasteIntoNote(cm: PasteEditor, clipboard: DataTransfer | null): boolean {
  if (!clipboard || cm.isReadOnly() || inNoteCode(cm, cm.getCursor('from'))) return false
  const plain = clipboard.getData('text/plain')
  const link = address(plain)
  const markdown = link ? null : clipboardMarkdown(clipboard.getData('text/html'))
  const text = link ? linked(cm, link) : markdown && apart(cm, markdown, plain)
  if (!text) return false
  cm.replaceSelection(text, 'paste')
  return true
}
