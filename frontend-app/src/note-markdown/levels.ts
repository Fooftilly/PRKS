import { columns, isRule, noteLines, type NoteLines } from './code-blocks'
import { selectedLines, type NoteSelection } from './tasks'

const ITEM = /^([ \t]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)/

interface Line {
  quote: string
  /** The column where the rest of the line starts. */
  column: number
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
  let column = 0
  /** The column of a tab that belongs to the quote before it, as the space after a quote does. */
  let own = 0
  for (let level = 0; level < within; level += 1) {
    const mark = /^([ \t]*)> ?/.exec(text.slice(quote.length))
    if (!mark || columns(mark[1]!, column) - own > 3) break
    column += columns(mark[0], column)
    quote += mark[0]
    own = mark[0].endsWith('>') && text[quote.length] === '\t' ? 1 : 0
  }
  const rest = text.slice(quote.length)
  const item = isRule(rest) ? null : ITEM.exec(rest)
  const lead = /^[ \t]*/.exec(rest)![0]
  const indent = columns(lead, column) - own
  const digits = item ? /^\d+/.exec(item[2]!)?.[0] : undefined
  return {
    quote,
    column,
    indent,
    lead: lead.length,
    inner: item ? innerColumn(rest, item[0], column) - own : null,
    number: digits ? Number(digits) : null,
    digits: digits?.length ?? 0,
    empty: !rest.trim(),
    mark: item ? item[2]!.trimEnd() + ' '.repeat(columns(item[0], column) - columns(item[0].trimEnd(), column)) : '',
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
    if (above.empty || lines.code[at] || lines.continued[at]) continue
    if (depth(above.quote) !== within) return null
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
    const goesOn = at === last + 1 && lines.continued[at]
    if (depth(next.quote) !== within && !goesOn) break
    if (next.empty) continue
    if (next.indent < line.inner! && !goesOn) break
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
    const { quote, column, indent, lead, empty, mark, marked } = read(editor, at, within)
    // A line that goes on without its quote mark has no place of its own.
    if (empty || depth(quote) !== within) continue
    const start = { line: at, ch: quote.length }
    let end = quote.length + lead + marked
    let width = indent
    let own = mark
    if (lines.code[at]) {
      // In a code sample, what looks like the mark of an item is text, and so is the space after that of the list.
      const text = editor.getLine(at)!
      end = quote.length + lead
      while (end > quote.length && column + columns(text.slice(quote.length, end - 1), column) >= lines.starts[at]!) end -= 1
      const over = Math.max(0, column + columns(text.slice(quote.length, end), column) - lines.starts[at]!)
      width -= columns(text.slice(end, quote.length + lead), column + columns(text.slice(quote.length, end), column)) + over
      own = ' '.repeat(over)
    }
    const space = (quote.endsWith('>') ? 1 : 0) + Math.max(0, width + move)
    editor.replaceRange(' '.repeat(space) + own, start, { line: at, ch: end })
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

/** The innermost quote at the start of a line: how many quotes stand around it, and the columns before its mark. */
function quoteAt(editor: NoteSelection, from: number, line: Line): { within: number; space: number } | null {
  const text = editor.getLine(from) ?? ''
  const within = depth(line.quote)
  if (text[line.quote.length + line.lead] === '>') {
    // The items around the quote take the space before it.
    const holder = itemAbove(editor, from, line, false, noteLines((at) => editor.getLine(at), from))
    if (holder && line.indent - holder.inner! <= 3) return { within, space: columns(text.slice(line.quote.length, line.quote.length + line.lead), line.column) }
  }
  if (!within) return null
  const outer = read(editor, from, within - 1)
  return { within: within - 1, space: columns(text.slice(outer.quote.length, outer.quote.length + outer.lead), outer.column) }
}

function moveQuote(editor: NoteSelection, at: number, { within, space }: { within: number; space: number }, step: 1 | -1, lines: NoteLines): void {
  const text = editor.getLine(at) ?? ''
  const outer = read(editor, at, within)
  const [start, column] = depth(outer.quote) === within ? [outer.quote.length, outer.column] : [0, 0]
  const before = /^[ \t]*/.exec(text.slice(start))![0]
  if (step > 0) {
    // The space before the quote can hold it in a list item.
    let kept = before
    while (columns(kept, column) > space) kept = kept.slice(0, -1)
    const ch = start + kept.length
    editor.replaceRange(' '.repeat(space - columns(kept, column)) + '> ', { line: at, ch }, { line: at, ch })
    return
  }
  // The line does not stand in the quote that goes.
  if (depth(outer.quote) !== within || (lines.code[at] && lines.quotes[at]! <= within)) return
  const mark = /^>[ \t]?/.exec(text.slice(start + before.length))?.[0]
  const ch = start + before.length
  if (mark && columns(before, column) - space <= 3) editor.replaceRange('', { line: at, ch }, { line: at, ch: ch + mark.length })
}

function change(editor: NoteSelection, step: 1 | -1): (() => void) | null {
  const { from, to } = selectedLines(editor)
  const line = read(editor, from)
  if (line.inner != null) {
    return moveItems(editor, from, to, step, true) ? () => { moveItems(editor, from, to, step, false) } : null
  }
  const lines = noteLines((at) => editor.getLine(at), to)
  if (lines.code[from]) return null
  const quote = quoteAt(editor, from, line)
  return quote && (() => {
    for (let at = from; at <= to; at += 1) moveQuote(editor, at, quote, step, lines)
  })
}

/** Whether the selected list items or quotes can go one level deeper (1) or back (-1). */
export function canMoveNoteLevel(editor: NoteSelection, step: 1 | -1): boolean {
  return change(editor, step) !== null
}

export function moveNoteLevel(editor: NoteSelection, step: 1 | -1): void {
  const move = change(editor, step)
  if (move) editor.operation(move)
}
