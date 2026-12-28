import { codeLines, columns, isRule, noteLines, type NoteLines } from './code-blocks'
import { selectedLines, type NoteSelection } from './tasks'

const QUOTE = /^ {0,3}>[ \t]?/
const ITEM = /^([ \t]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)/

interface Line {
  quote: string
  /** In columns, as Markdown counts: a tab goes to the next multiple of four. */
  indent: number
  /** The same in letters. */
  lead: number
  /** Where the text of a list item starts, which is where an item below it starts. */
  inner: number | null
  /** The number of an item in a numbered list. */
  number: number | null
  digits: number
  empty: boolean
  /** The mark of an item with the space after it. That space has no tab, whose width would change with its place. */
  mark: string
  /** The same in letters of the note. */
  marked: number
}

/** Without text, or with text that is far away and so is code, an item starts one column after its mark. */
function innerColumn(rest: string, item: string, from: number): number {
  const inner = columns(item, from)
  const mark = columns(item.trimEnd(), from)
  return rest.length > item.length && inner - mark <= 4 ? inner : mark + 1
}

/** Reads a line inside at most `within` quotes. A quote deeper than that is text, for example the text of an item. */
function read(editor: NoteSelection, at: number, within = Infinity): Line {
  const text = editor.getLine(at) ?? ''
  let quote = ''
  for (let level = 0; level < within; level += 1) {
    const mark = QUOTE.exec(text.slice(quote.length))
    if (!mark) break
    quote += mark[0]
  }
  const rest = text.slice(quote.length)
  const item = isRule(rest) ? null : ITEM.exec(rest)
  const lead = /^[ \t]*/.exec(rest)![0]
  const indent = columns(lead, quote.length)
  const digits = item ? /^\d+/.exec(item[2]!)?.[0] : undefined
  return {
    quote,
    indent,
    lead: lead.length,
    inner: item ? innerColumn(rest, item[0], quote.length) : null,
    number: digits ? Number(digits) : null,
    digits: digits?.length ?? 0,
    empty: !rest.trim(),
    mark: item ? item[2]!.trimEnd() + ' '.repeat(columns(item[0], quote.length) - columns(item[0].trimEnd(), quote.length)) : '',
    marked: item ? item[2]!.length : 0,
  }
}

const depth = (quote: string) => quote.replace(/[^>]/g, '').length

/** The nearest item above that can hold (`deeper`) or holds the item at `from`. */
function itemAbove(editor: NoteSelection, from: number, line: Line, deeper: boolean, lines: NoteLines): Line | null {
  const within = depth(line.quote)
  // A line ends every item whose text starts further in.
  let least = deeper ? Infinity : line.indent
  for (let at = from - 1; at >= 0 && least > 0; at -= 1) {
    const above = read(editor, at, within)
    if (depth(above.quote) !== within) return null
    if (above.empty || lines.code[at] || lines.continued[at]) continue
    if (above.inner != null && above.inner <= least && (!deeper || above.indent <= line.indent)) return above
    least = Math.min(least, above.indent)
  }
  return null
}

/** An item takes the number after the item before it. A list that does not start with 1 would not start at all. */
function number(editor: NoteSelection, at: number, within: number, lines: NoteLines): void {
  const line = read(editor, at, within)
  if (line.number == null) return
  let next = 1
  for (let before = at - 1; before >= 0; before -= 1) {
    const above = read(editor, before, within)
    if (above.empty || lines.code[before] || lines.continued[before]) continue
    if (depth(above.quote) !== depth(line.quote) || above.indent < line.indent) break
    if (above.indent > line.indent || above.inner == null) continue
    if (above.number != null) next = above.number + 1
    break
  }
  const start = line.quote.length + line.lead
  editor.replaceRange(String(next), { line: at, ch: start }, { line: at, ch: start + line.digits })
}

/** The last line of the item at `from`, with everything under it. */
function itemEnd(editor: NoteSelection, from: number, line: Line, lines: NoteLines): number {
  const within = depth(line.quote)
  let last = from
  for (let at = from + 1; at < editor.lineCount(); at += 1) {
    const next = read(editor, at, within)
    if (depth(next.quote) !== within) break
    if (next.empty) continue
    if (next.indent < line.inner! && !(at === last + 1 && lines.continued[at])) break
    last = at
  }
  return last
}

function itemMove(editor: NoteSelection, from: number, line: Line, step: 1 | -1, lines: NoteLines): number {
  const above = itemAbove(editor, from, line, step > 0, lines)
  if (!above) return 0
  const by = (step > 0 ? above.inner! : above.indent) - line.indent
  return by * step > 0 ? by : 0
}

function moveItem(editor: NoteSelection, from: number, last: number, line: Line, by: number, lines: NoteLines): void {
  const within = depth(line.quote)
  let move = by
  for (let at = from; at <= last; at += 1) {
    const { quote, indent, lead, empty, mark, marked } = read(editor, at, within)
    if (empty) continue
    const start = { line: at, ch: quote.length }
    // In a code sample, what looks like the mark of an item is text.
    const own = lines.code[at] ? { mark: '', marked: 0 } : { mark, marked }
    editor.replaceRange(' '.repeat(Math.max(0, indent + move)) + own.mark, start, { line: at, ch: quote.length + lead + own.marked })
    if (at === from) {
      number(editor, at, within, lines)
      // A number with one digit more or less moves the text of the item by another distance.
      move = read(editor, at, within).inner! - line.inner!
    }
  }
}

/** Every selected item goes its own way with what stands under it, so no item loses its children. */
function moveItems(editor: NoteSelection, from: number, to: number, step: 1 | -1, dry: boolean): boolean {
  const lines = noteLines((at) => editor.getLine(at), dry ? to : editor.lineCount() - 1)
  if (lines.code[from]) return false
  let moved = false
  for (let at = from; at <= to;) {
    const line = read(editor, at)
    if (line.inner == null || lines.code[at]) {
      at += 1
      continue
    }
    const last = itemEnd(editor, at, line, lines)
    const by = itemMove(editor, at, line, step, lines)
    if (by) {
      if (dry) return true
      moveItem(editor, at, last, line, by, lines)
      moved = true
    }
    at = last + 1
  }
  return moved
}

function change(editor: NoteSelection, step: 1 | -1): (() => void) | null {
  const { from, to } = selectedLines(editor)
  const line = read(editor, from)
  if (line.inner != null) {
    return moveItems(editor, from, to, step, true) ? () => { moveItems(editor, from, to, step, false) } : null
  }
  if (!line.quote || codeLines((at) => editor.getLine(at), from)[from]) return null
  return () => {
    for (let at = from; at <= to; at += 1) {
      const text = editor.getLine(at) ?? ''
      // The space before the quote can hold it in a list item.
      const lead = line.quote.indexOf('>')
      const ch = Math.min(/^ */.exec(text)![0].length, lead)
      const mark = QUOTE.exec(text)?.[0].trimStart()
      if (step > 0) editor.replaceRange(' '.repeat(lead - ch) + '> ', { line: at, ch }, { line: at, ch })
      else if (mark) {
        const start = text.indexOf('>')
        editor.replaceRange('', { line: at, ch: start }, { line: at, ch: start + mark.length })
      }
    }
  }
}

/** Whether the selected list items or quotes can go one level deeper (1) or back (-1). */
export function canMoveNoteLevel(editor: NoteSelection, step: 1 | -1): boolean {
  return change(editor, step) !== null
}

export function moveNoteLevel(editor: NoteSelection, step: 1 | -1): void {
  const move = change(editor, step)
  if (move) editor.operation(move)
}
