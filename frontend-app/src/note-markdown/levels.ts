import type { NoteSelection } from './tasks'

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
}

function columns(space: string, from = 0): number {
  let at = from
  for (const letter of space) at += letter === '\t' ? 4 - at % 4 : 1
  return at - from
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
  const item = ITEM.exec(rest)
  const lead = /^[ \t]*/.exec(rest)![0]
  const indent = columns(lead, quote.length)
  const digits = item ? /^\d+/.exec(item[2]!)?.[0] : undefined
  return {
    quote,
    indent,
    lead: lead.length,
    inner: item ? columns(item[0], quote.length) : null,
    number: digits ? Number(digits) : null,
    digits: digits?.length ?? 0,
    empty: !rest.trim(),
  }
}

const depth = (quote: string) => quote.replace(/[^>]/g, '').length

/** The nearest item above that can hold (`deeper`) or holds the item at `from`. */
function itemAbove(editor: NoteSelection, from: number, line: Line, deeper: boolean): Line | null {
  for (let at = from - 1; at >= 0; at -= 1) {
    const above = read(editor, at, depth(line.quote))
    if (depth(above.quote) !== depth(line.quote)) return null
    if (above.empty) continue
    if (above.inner == null) {
      if (above.indent === 0) return null
      continue
    }
    if (deeper ? above.indent <= line.indent : above.indent < line.indent) return above
  }
  return null
}

/** An item takes the number after the item before it. A list that does not start with 1 would not start at all.
 * Returns by how much its text moved to the right. */
function number(editor: NoteSelection, at: number, within: number): number {
  const line = read(editor, at, within)
  if (line.number == null) return 0
  let next = 1
  for (let before = at - 1; before >= 0; before -= 1) {
    const above = read(editor, before, within)
    if (above.empty) continue
    if (depth(above.quote) !== depth(line.quote) || above.indent < line.indent) break
    if (above.indent > line.indent || above.inner == null) continue
    if (above.number != null) next = above.number + 1
    break
  }
  const start = line.quote.length + line.lead
  editor.replaceRange(String(next), { line: at, ch: start }, { line: at, ch: start + line.digits })
  return String(next).length - line.digits
}

/** The last line of the item at `from`, with everything under it. */
function itemEnd(editor: NoteSelection, from: number, line: Line): number {
  const within = depth(line.quote)
  let last = from
  for (let at = from + 1; at < editor.lineCount(); at += 1) {
    const next = read(editor, at, within)
    if (depth(next.quote) !== within) break
    if (next.empty) continue
    // After an empty line only text that starts at the text of the item still belongs to it.
    if (at > last + 1 ? next.indent < line.inner! : next.indent <= line.indent) break
    last = at
  }
  return last
}

function itemMove(editor: NoteSelection, from: number, line: Line, step: 1 | -1): number {
  const above = itemAbove(editor, from, line, step > 0)
  const by = (step > 0 ? above?.inner ?? line.indent : above?.indent ?? 0) - line.indent
  return by * step > 0 ? by : 0
}

function moveItem(editor: NoteSelection, from: number, last: number, line: Line, by: number): void {
  const within = depth(line.quote)
  // A number with one digit more or less moves everything under it too.
  let move = by
  for (let at = from; at <= last; at += 1) {
    const { quote, indent, lead, empty } = read(editor, at, within)
    if (empty) continue
    const start = { line: at, ch: quote.length }
    editor.replaceRange(' '.repeat(Math.max(0, indent + move)), start, { line: at, ch: quote.length + lead })
    if (at === from) move += number(editor, at, within)
  }
}

/** Every selected item goes its own way with what stands under it, so no item loses its children. */
function moveItems(editor: NoteSelection, from: number, to: number, step: 1 | -1, dry: boolean): boolean {
  let moved = false
  for (let at = from; at <= to; at += 1) {
    const line = read(editor, at)
    if (line.inner == null) continue
    const last = itemEnd(editor, at, line)
    const by = itemMove(editor, at, line, step)
    if (by) {
      if (dry) return true
      moveItem(editor, at, last, line, by)
      moved = true
    }
    at = last
  }
  return moved
}

function change(editor: NoteSelection, step: 1 | -1): (() => void) | null {
  const from = editor.getCursor('from').line
  const to = editor.getCursor('to').line
  const line = read(editor, from)
  if (line.inner != null) {
    return moveItems(editor, from, to, step, true) ? () => { moveItems(editor, from, to, step, false) } : null
  }
  if (!line.quote) return null
  return () => {
    for (let at = from; at <= to; at += 1) {
      const text = editor.getLine(at) ?? ''
      const mark = /^ {0,3}>[ \t]?/.exec(text)?.[0]
      if (step > 0) editor.replaceRange('> ', { line: at, ch: 0 }, { line: at, ch: 0 })
      else if (mark) editor.replaceRange('', { line: at, ch: 0 }, { line: at, ch: mark.length })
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
