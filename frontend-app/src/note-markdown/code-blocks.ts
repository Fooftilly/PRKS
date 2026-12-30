/** In columns, as Markdown counts: a tab goes to the next multiple of four. */
export function columns(space: string, from = 0): number {
  let at = from
  for (const letter of space) at += letter === '\t' ? 4 - at % 4 : 1
  return at - from
}

const MARK = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/
/** The text of a footnote. */
const DEFINITION = /^\[\^[^\]\s]+\]:/
const FENCE = /^(`{3,}(?!`))[^`]*$|^(~{3,})/
/** Makes a heading of the paragraph above it. */
const UNDERLINE = /^(?:=+|-+)[ \t]*$/
const HEADING = /^#{1,6}(?:\s|$)/
/** HTML whose text is no Markdown until the end that belongs to it, also over empty lines. */
const RAW = /^<(?:(pre|script|style|textarea)(?=[\s>]|$)|!--)/i
/** Other HTML, whose text is no Markdown until an empty line. */
const HTML = new RegExp('^</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt'
  + '|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav'
  + '|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\\s>]|/>|$)', 'i')
/** The same for any tag that has the line for itself and does not go on with a paragraph. */
const ALONE = /^<(?:\/[a-z][a-z0-9-]*\s*|[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?)>$/i
/** A line of its own across the text, which looks like items in items. */
const RULE = /^([-*_])(?:[ \t]*\1){2,}$/

export const isRule = (text: string) => RULE.test(text.trim())

/** Whether a line of a note stands in a code sample. */
export function inCodeBlock(lineAt: (line: number) => string | undefined, line: number): boolean {
  return codeLines(lineAt, line)[line] ?? false
}

/** The rest of a line, with the space before its text in single spaces. */
class Rest {
  space = 0
  text = ''
  /** Where `space` starts on the line. */
  column = 0

  constructor(line: string) { this.set(line) }

  private set(rest: string): void {
    this.text = rest.trimStart()
    this.space = columns(rest.slice(0, rest.length - this.text.length), this.column)
  }

  skipSpace(count: number): void {
    this.space -= count
    this.column += count
  }

  /** Goes past the sign at the start of the text. */
  skipSign(sign: string): void {
    this.column += this.space + sign.length
    this.set(this.text.slice(sign.length))
  }

  skipQuote(): boolean {
    if (this.space > 3 || !this.text.startsWith('>')) return false
    this.skipSign('>')
    if (this.space) this.skipSpace(1)
    return true
  }
}

export interface NoteLines {
  /** Whether a line stands in a code sample, fenced or four columns in, inside the quotes and lists around it. */
  code: boolean[]
  /** Whether a line only goes on with the paragraph above it, wherever it starts. */
  continued: boolean[]
  /** How many quotes a line of a code sample stands in: a further `>` on it is text. */
  quotes: number[]
  /** The column where the text of a line of a code sample starts: what stands before it belongs to the quotes and lists. */
  starts: number[]
}

export function codeLines(lineAt: (line: number) => string | undefined, last: number): boolean[] {
  return noteLines(lineAt, last).code
}

/**
 * Where new paragraphs can stand when a caret is in a code sample: after the sample, or before it when
 * nothing ends it. Null when they can stand at the caret.
 */
export function placeOutsideCode(lineAt: (line: number) => string, last: number, caret: { line: number; ch: number }): { line: number; ch: number } | null {
  // A line of text after the note is code only when a sample is still open there.
  const code = codeLines((at) => at <= last ? lineAt(at) : at === last + 1 ? '' : 'x', last + 2)
  let line = caret.line
  const opening = !code[line] && caret.ch > 0 && !!lineAt(line).trim()
  if (!code[opening ? line + 1 : line]) return null
  if (opening) line += 1
  let end = line
  while (code[end + 1]) end += 1
  if (end <= last) return { line: end, ch: lineAt(end).length }
  while (code[line - 1]) line -= 1
  return { line: Math.max(0, line - 1), ch: 0 }
}

/** Reads the note from its start up to `last`. */
export function noteLines(lineAt: (line: number) => string | undefined, last: number): NoteLines {
  const code: boolean[] = new Array(last + 1).fill(false)
  const continued: boolean[] = new Array(last + 1).fill(false)
  const quotes: number[] = new Array(last + 1).fill(0)
  const starts: number[] = new Array(last + 1).fill(0)
  /** What is open around the line, from the outside in: a quote, a footnote, or a list item with the width before its text. */
  const open: ('quote' | 'footnote' | number)[] = []
  let fence = ''
  let raw = ''
  let html = false
  let paragraph = false
  /** Whether the last line is an item without text, which an empty line ends. */
  let bare = false

  const sample = (at: number, rest: Rest): void => {
    code[at] = true
    starts[at] = rest.column
    quotes[at] = open.filter((box) => box === 'quote').length
  }

  /** How many of the open quotes and items the line stands in. */
  const enter = (rest: Rest): number => {
    let depth = 0
    for (const box of open) {
      if (box === 'quote') {
        if (!rest.skipQuote()) break
      } else if (box === 'footnote') {
        if (rest.text && rest.space < 2) break
        rest.skipSpace(Math.min(rest.space, 4))
      } else if (rest.text) {
        if (rest.space < box) break
        rest.skipSpace(box)
      }
      depth += 1
    }
    return depth
  }

  /** Opens the quotes and items that start on the line. Returns whether text can follow in the last of them. */
  const start = (rest: Rest): boolean => {
    while (rest.space < 4 && !isRule(rest.text)) {
      if (rest.skipQuote()) {
        open.push('quote')
        continue
      }
      const definition = rest.space ? null : DEFINITION.exec(rest.text)
      if (definition) {
        rest.skipSign(definition[0])
        rest.skipSpace(rest.space)
        open.push('footnote')
        continue
      }
      const mark = MARK.exec(rest.text)?.[0]
      if (!mark) break
      const before = rest.space
      rest.skipSign(mark)
      const far = !rest.text || rest.space > 4
      const gap = far ? 1 : rest.space
      open.push(before + mark.length + gap)
      if (far) return false
      rest.skipSpace(gap)
    }
    return true
  }

  for (let at = 0; at <= last; at += 1) {
    const rest = new Rest(lineAt(at) ?? '')
    const depth = enter(rest)
    if (fence && depth === open.length) {
      sample(at, rest)
      const end = rest.text.trimEnd()
      if (rest.space < 4 && end.startsWith(fence) && !end.replaceAll(fence[0]!, '')) fence = ''
      continue
    }
    fence = ''
    if (raw && depth === open.length) {
      sample(at, rest)
      if (rest.text.toLowerCase().includes(raw)) raw = ''
      continue
    }
    raw = ''
    if (html && rest.text && depth === open.length) {
      sample(at, rest)
      continue
    }
    html = false
    if (!rest.text) {
      open.length = bare && depth === open.length ? depth - 1 : depth
      paragraph = false
      bare = false
      continue
    }
    bare = false
    // A paragraph goes on without its indent in a list or a quote, but not in a footnote.
    if (open.includes('footnote', depth)) paragraph = false
    const inParagraph: boolean = paragraph && depth === open.length
    if (inParagraph && rest.space < 4 && UNDERLINE.test(rest.text)) {
      continued[at] = true
      paragraph = false
      continue
    }
    // A mark alone starts no item in a paragraph.
    if ((inParagraph && !rest.text.replace(MARK, '').trim()) || (paragraph && (rest.space > 3 || (depth < open.length && goesOn(rest.text))))) {
      continued[at] = true
      continue
    }
    open.length = depth
    const text = start(rest)
    bare = !text && !rest.text
    if (text && rest.space > 3) {
      sample(at, rest)
      paragraph = false
      continue
    }
    const opened = text ? FENCE.exec(rest.text) : null
    if (opened) fence = opened[1] ?? opened[2]!
    const kept = text ? RAW.exec(rest.text) : null
    html = text && !kept && (HTML.test(rest.text) || (!(inParagraph && open.length === depth) && ALONE.test(rest.text.trimEnd())))
    if (kept) {
      raw = kept[1] ? `</${kept[1].toLowerCase()}>` : '-->'
      if (rest.text.toLowerCase().includes(raw)) raw = ''
    }
    paragraph = text && !!rest.text && !opened && !HEADING.test(rest.text) && !isRule(rest.text) && !kept && !html
    continued[at] = inParagraph && paragraph && open.length === depth
  }
  return { code, continued, quotes, starts }
}

/** Whether the text can only go on with a paragraph above it, wherever it starts. */
function goesOn(text: string): boolean {
  return !!text && !/^(?:>|<[a-z!/?])/i.test(text) && !HEADING.test(text) && !FENCE.test(text) && !isRule(text) && !MARK.test(text) && !DEFINITION.test(text)
}
