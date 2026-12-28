import { clipboardMarkdown } from './clipboard-markdown'

interface Position { line: number; ch: number }

export interface PasteEditor {
  getCursor(which?: 'from' | 'to'): Position
  getLine(line: number): string
  getSelection(): string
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
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(cm.getLine(at))?.[1]
    if (!mark) continue
    if (!fence) fence = mark
    else if (mark[0] === fence[0] && mark.length >= fence.length) fence = ''
  }
  if (fence) return true
  return (cm.getLine(line).slice(0, ch).match(/`/g)?.length ?? 0) % 2 === 1
}

function linked(cm: PasteEditor, link: string): string | null {
  const word = cm.getSelection()
  if (!word.trim() || /[\n[\]]/.test(word) || address(word)) return null
  const from = cm.getCursor('from')
  // The selection already is the address of a link.
  if (/(?:\]\(|<)$/.test(cm.getLine(from.line).slice(0, from.ch))) return null
  const [, before, text, after] = /^(\s*)(.*?)(\s*)$/.exec(word)!
  return `${before}[${text}](${link.replace(/[()]/g, (sign) => (sign === '(' ? '%28' : '%29'))})${after}`
}

/** Text of several blocks, or of one block that must start a line, stands apart from the text around it. */
function apart(cm: PasteEditor, text: string): string {
  if (!/\n|^(?:#{1,6} |- |\d+\. |> |```|\|)/.test(text)) return text
  const from = cm.getCursor('from')
  const to = cm.getCursor('to')
  const before = cm.getLine(from.line).slice(0, from.ch).trim() ? '\n\n' : ''
  const after = cm.getLine(to.line).slice(to.ch).trim() ? '\n\n' : ''
  return `${before}${text}${after}`
}

/** Pastes formatted text as Markdown, or an address as a link. False leaves the paste to the editor. */
export function pasteIntoNote(cm: PasteEditor, clipboard: DataTransfer | null): boolean {
  if (!clipboard || cm.listSelections().length !== 1 || inCode(cm, cm.getCursor('from'))) return false
  const link = address(clipboard.getData('text/plain'))
  const markdown = link ? null : clipboardMarkdown(clipboard.getData('text/html'))
  const text = link ? linked(cm, link) : markdown && apart(cm, markdown)
  if (!text) return false
  cm.replaceSelection(text, 'end', 'paste')
  cm.scrollIntoView(null)
  return true
}
