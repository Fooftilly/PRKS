import { columns, inCodeBlock } from './code-blocks'
import { selectedLines, type NoteSelection } from './tasks'

const QUOTE = /^ {0,3}>[ \t]?/
/** A line that starts a block of its own, and so cannot go on with the paragraph above it. */
const STARTS_BLOCK = /^(?:#{1,6}(?:[ \t]|$)|>|`{3}|~{3}|[-*_](?:[ \t]*[-*_]){2,}[ \t]*$|<[a-z!/?])/i
const FENCE = /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})/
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
  /** Whether it can go on with a paragraph above it, wherever it starts. */
  goesOn: boolean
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
  const item = ITEM.exec(rest)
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
    goesOn: !item && !STARTS_BLOCK.test(rest.trimStart()),
  }
}

const isCode = (editor: NoteSelection, at: number) => inCodeBlock((line) => editor.getLine(line), at)

const depth = (quote: string) => quote.replace(/[^>]/g, '').length

/** Whether the line only goes on with the paragraph of the line above it. */
function isContinued(editor: NoteSelection, at: number, within: number): boolean {
  if (at < 1 || !read(editor, at, within).goesOn) return false
  const above = read(editor, at - 1, within)
  return !above.empty && depth(above.quote) === within && (above.goesOn || above.inner != null)
}

/** The nearest item above that can hold (`deeper`) or holds the item at `from`. */
function itemAbove(editor: NoteSelection, from: number, line: Line, deeper: boolean): Line | null {
  for (let at = from - 1; at >= 0; at -= 1) {
    const above = read(editor, at, depth(line.quote))
    if (depth(above.quote) !== depth(line.quote)) return null
    if (above.empty) continue
    if (above.inner == null) {
      if (above.indent === 0 && !isContinued(editor, at, depth(line.quote))) return null
      continue
    }
    if (deeper ? above.indent <= line.indent : above.indent < line.indent) {
      if (!isCode(editor, at)) return above
    }
  }
  return null
}

/** An item takes the number after the item before it. A list that does not start with 1 would not start at all. */
function number(editor: NoteSelection, at: number, within: number): void {
  const line = read(editor, at, within)
  if (line.number == null) return
  let next = 1
  for (let before = at - 1; before >= 0; before -= 1) {
    const above = read(editor, before, within)
    if (above.empty || isContinued(editor, before, within)) continue
    if (depth(above.quote) !== depth(line.quote) || above.indent < line.indent) break
    if (above.indent > line.indent || above.inner == null) continue
    if (above.number != null) next = above.number + 1
    break
  }
  const start = line.quote.length + line.lead
  editor.replaceRange(String(next), { line: at, ch: start }, { line: at, ch: start + line.digits })
}

/** The last line of the item at `from`, with everything under it. */
function itemEnd(editor: NoteSelection, from: number, line: Line): number {
  const within = depth(line.quote)
  let last = from
  for (let at = from + 1; at < editor.lineCount(); at += 1) {
    const next = read(editor, at, within)
    if (depth(next.quote) !== within) break
    if (next.empty) continue
    if (next.indent < line.inner! && !(at === last + 1 && isContinued(editor, at, within))) break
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
  let move = by
  let fence = ''
  /** Where the text of each open item starts, the innermost last. */
  const open = [line.inner!]
  for (let at = from; at <= last; at += 1) {
    const { quote, indent, lead, inner, empty, mark, marked } = read(editor, at, within)
    if (empty) continue
    const start = { line: at, ch: quote.length }
    const fenceMark = FENCE.exec(editor.getLine(at)!.slice(quote.length + lead))?.[1]
    while (open.length > 1 && indent < open.at(-1)!) open.pop()
    // In a code sample, fenced or four columns in, what looks like the mark of an item is text.
    const code = fence !== '' || indent >= open.at(-1)! + 4
    if (!code && at > from && inner != null) open.push(inner)
    const own = code ? { mark: '', marked: 0 } : { mark, marked }
    if (!fence) fence = fenceMark ?? ''
    else if (fenceMark?.startsWith(fence)) fence = ''
    editor.replaceRange(' '.repeat(Math.max(0, indent + move)) + own.mark, start, { line: at, ch: quote.length + lead + own.marked })
    if (at === from) {
      number(editor, at, within)
      // A number with one digit more or less moves the text of the item by another distance.
      move = read(editor, at, within).inner! - line.inner!
    }
  }
}

/** Every selected item goes its own way with what stands under it, so no item loses its children. */
function moveItems(editor: NoteSelection, from: number, to: number, step: 1 | -1, dry: boolean): boolean {
  let moved = false
  for (let at = from; at <= to; at += 1) {
    const line = read(editor, at)
    if (line.inner == null || isCode(editor, at)) continue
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
  const { from, to } = selectedLines(editor)
  if (isCode(editor, from)) return null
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
