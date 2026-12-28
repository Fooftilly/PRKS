/** In columns, as Markdown counts: a tab goes to the next multiple of four. */
export function columns(space: string, from = 0): number {
  let at = from
  for (const letter of space) at += letter === '\t' ? 4 - at % 4 : 1
  return at - from
}

const QUOTE = /^ {0,3}>[ \t]?/
const MARK = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/
const FENCE = /^(`{3,}(?!`))[^`]*$|^(~{3,})/

/** Whether a line of a note stands in a code sample. */
export function inCodeBlock(lineAt: (line: number) => string | undefined, line: number): boolean {
  return codeLines(lineAt, line)[line] ?? false
}

/** For each line up to `last`, whether it stands in a code sample, fenced or four columns in, inside the quote and list around it. */
export function codeLines(lineAt: (line: number) => string | undefined, last: number): boolean[] {
  const code: boolean[] = new Array(last + 1).fill(false)
  let fence: { mark: string; quotes: number; indent: number } | null = null
  let quotes = 0
  /** Where the text of each open list item starts. */
  let items: number[] = []
  let afterText = false
  for (let at = 0; at <= last; at += 1) {
    let rest = lineAt(at) ?? ''
    let column = 0
    let depth = 0
    for (let mark; (!fence || depth < fence.quotes) && (mark = QUOTE.exec(rest)); depth += 1) {
      column += columns(mark[0], column)
      rest = rest.slice(mark[0].length)
    }
    let text = rest.trimStart()
    let indent = column + columns(rest.slice(0, rest.length - text.length), column)
    if (fence) {
      if (depth === fence.quotes && (!text || indent >= fence.indent)) {
        code[at] = true
        const end = text.trimEnd()
        if (end.startsWith(fence.mark) && !end.replaceAll(fence.mark[0]!, '') && indent < Math.max(fence.indent, column) + 4) fence = null
        continue
      }
      fence = null
    }
    if (!text) {
      afterText = false
      if (depth < quotes) items = []
      quotes = depth
      continue
    }
    if (depth !== quotes) {
      items = []
      quotes = depth
      afterText = false
    }
    while (items.length && indent < items.at(-1)!) items.pop()
    if (indent >= (items.at(-1) ?? column) + 4) {
      code[at] = !afterText
      continue
    }
    afterText = true
    for (let mark; (mark = MARK.exec(text)); ) {
      const after = text.slice(mark[0].length)
      const next = after.trimStart()
      const gap = columns(after.slice(0, after.length - next.length), indent + mark[0].length)
      const far = !next || gap > 4
      indent += mark[0].length + (far ? 1 : gap)
      items.push(indent)
      text = far ? '' : next
      afterText = !far
    }
    const opened = FENCE.exec(text)
    if (opened) fence = { mark: opened[1] ?? opened[2]!, quotes: depth, indent: items.at(-1) ?? 0 }
    if (opened || /^#{1,6}(?:\s|$)/.test(text)) afterText = false
  }
  return code
}
