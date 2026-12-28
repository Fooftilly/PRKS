import { clipboardMarkdown } from './clipboard-markdown'

interface Position { line: number; ch: number }

export interface PasteEditor {
  getCursor(which?: 'from' | 'to'): Position
  getLine(line: number): string
  getSelection(): string
  getTokenAt(at: Position, precise: boolean): { type: string | null }
  listSelections(): unknown[]
  replaceSelection(text: string, select: 'end', origin: string): void
  scrollIntoView(what: null): void
}

/** One web address and nothing else. */
function address(text: string): string | null {
  const value = text.trim()
  return /^https?:\/\/[^\s<>]+$/i.test(value) && URL.canParse(value) ? value : null
}

/** Code keeps what is pasted as it is. */
function inCode(cm: PasteEditor, { line, ch }: Position): boolean {
  let fence = ''
  for (let at = 0; at < line; at += 1) {
    const mark = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}|~{3,})/.exec(cm.getLine(at))?.[1]
    if (!mark) continue
    if (!fence) fence = mark
    else if (mark[0] === fence[0] && mark.length >= fence.length) fence = ''
  }
  if (fence) return true
  const type = (at: number) => cm.getTokenAt({ line, ch: at }, true).type?.split(' ') ?? []
  const before = type(ch)
  const after = ch < cm.getLine(line).length ? type(ch + 1) : []
  // The editor calls code a comment. Beside the marks of a code span is not inside it.
  if (!before.includes('comment')) return ch === 0 && after.includes('comment') && !after.includes('formatting')
  return after.includes('comment') || !before.includes('formatting')
}

function linked(cm: PasteEditor, link: string): string | null {
  const word = cm.getSelection()
  if (!word.trim() || /[\n[\]\\]/.test(word) || address(word)) return null
  const from = cm.getCursor('from')
  // The selection already is the address of a link, or stands in its text.
  if (/(?:\]\(|<)$/.test(cm.getLine(from.line).slice(0, from.ch))) return null
  if (cm.getTokenAt({ line: from.line, ch: from.ch + 1 }, true).type?.split(' ').includes('link')) return null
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
  if (!clipboard || cm.listSelections().length !== 1 || inCode(cm, cm.getCursor('from'))) return false
  const plain = clipboard.getData('text/plain')
  const link = address(plain)
  const markdown = link ? null : clipboardMarkdown(clipboard.getData('text/html'))
  const text = link ? linked(cm, link) : markdown && apart(cm, markdown, plain)
  if (!text) return false
  cm.replaceSelection(text, 'end', 'paste')
  cm.scrollIntoView(null)
  return true
}
