import type { NoteSelection } from './tasks'

const QUOTE = /^ {0,3}>[ \t]?/
const ITEM = /^([ \t]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)/

interface Line {
  quote: string
  indent: number
  /** Where the text of a list item starts, which is where an item below it starts. */
  inner: number | null
  /** The number of an item in a numbered list. */
  number: number | null
  digits: number
  empty: boolean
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
  const indent = /^[ \t]*/.exec(rest)![0].length
  const digits = item ? /^\d+/.exec(item[2]!)?.[0] : undefined
  return { quote, indent, inner: item ? item[0].length : null, number: digits ? Number(digits) : null, digits: digits?.length ?? 0, empty: !rest.trim() }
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
  const start = line.quote.length + line.indent
  editor.replaceRange(String(next), { line: at, ch: start }, { line: at, ch: start + line.digits })
  return String(next).length - line.digits
}

function change(editor: NoteSelection, step: 1 | -1): (() => void) | null {
  const from = editor.getCursor('from').line
  const to = editor.getCursor('to').line
  const line = read(editor, from)
  if (line.inner != null) {
    const within = depth(line.quote)
    const above = itemAbove(editor, from, line, step > 0)
    const target = step > 0 ? above?.inner ?? line.indent : above?.indent ?? 0
    const by = target - line.indent
    if (step > 0 ? by <= 0 : by >= 0) return null
    let last = to
    // Everything under the selected items moves with them.
    let holder = line
    for (let at = from + 1; at <= to; at += 1) {
      const next = read(editor, at, within)
      if (next.inner != null && next.indent <= holder.indent) holder = next
    }
    let gap = false
    for (let at = to + 1; at < editor.lineCount(); at += 1) {
      const next = read(editor, at, within)
      if (depth(next.quote) !== within) break
      if (next.empty) {
        gap = true
        continue
      }
      // After an empty line only text that starts at the text of the item still belongs to it.
      if (gap ? next.indent < holder.inner! : next.indent <= holder.indent) break
      last = at
    }
    return () => {
      // A number with one digit more or less moves everything under it too.
      let wider = 0
      for (let at = from; at <= last; at += 1) {
        const { quote, indent, inner, empty } = read(editor, at, within)
        if (empty) continue
        const item = inner != null && indent <= line.indent
        const move = item ? by : by + wider
        const start = { line: at, ch: quote.length }
        if (move > 0) editor.replaceRange(' '.repeat(move), start, start)
        else editor.replaceRange('', start, { line: at, ch: quote.length + Math.min(-move, indent) })
        if (item) wider = indent === line.indent ? number(editor, at, within) : 0
      }
    }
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
