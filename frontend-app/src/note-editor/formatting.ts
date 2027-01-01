import type { NoteFormat, NoteText, Position } from './types'

const LIST = /^(\s*)(?:\*|-|\+|\d*\.)(\s+)/

function replaceLine(text: NoteText, line: number, next: string): void {
  text.replaceRange(next, { line, ch: 0 }, { line, ch: Infinity })
}

function eachLine(text: NoteText, change: (source: string, at: number) => string): void {
  const first = text.getCursor('from').line
  const last = text.getCursor('to').line
  text.operation(() => {
    for (let line = first; line <= last; line += 1) replaceLine(text, line, change(text.getLine(line), line - first))
  })
  text.focus()
}

/** Moves a place by letters of its line. */
function moved({ line, ch }: Position, by: number): Position {
  return { line, ch: Math.max(0, ch + by) }
}

const MARKS = {
  bold: { mark: '**', before: /(\*\*|__)(?![\s\S]*(\*\*|__))/, after: /(\*\*|__)/, inside: /\*\*|__/g },
  italic: { mark: '*', before: /(\*|_)(?![\s\S]*(\*|_))/, after: /(\*|_)/, inside: /[*_]/g },
}

/** Makes the selection bold or italic, or takes that away from the text around the caret. */
export function toggleMark(text: NoteText, format: 'bold' | 'italic'): void {
  const { mark, before, after, inside } = MARKS[format]
  const from = text.getCursor('from')
  const to = text.getCursor('to')
  text.operation(() => {
    if (text.formatsAt(from).has(format)) {
      const line = text.getLine(from.line)
      replaceLine(text, from.line, line.slice(0, from.ch).replace(before, '') + line.slice(from.ch).replace(after, ''))
      text.setSelection(moved(from, -mark.length), to.line === from.line ? moved(to, -mark.length) : to)
      return
    }
    const selected = text.getSelection().replace(inside, '')
    text.replaceSelection(mark + selected + mark)
    const start = text.indexFromPos(from) + mark.length
    text.setSelection(text.posFromIndex(start), text.posFromIndex(start + selected.length))
  })
  text.focus()
}

/** Gives the selected lines a level of heading. The same level again takes it away. */
export function setHeading(text: NoteText, level: number): void {
  eachLine(text, (line) => {
    const [marks, rest] = heading(line)
    return marks === level ? rest : `${'#'.repeat(level)} ${rest}`
  })
}

/** One level down (1) or up (-1). After the last level stands a line without a heading. */
export function changeHeading(text: NoteText, step: 1 | -1): void {
  eachLine(text, (line) => {
    const [marks, rest] = heading(line)
    const level = (marks + step + 7) % 7
    return level ? `${'#'.repeat(level)} ${rest}` : rest
  })
}

function heading(line: string): [number, string] {
  const marks = /^(#{1,6})(?: |$)/.exec(line)
  return marks ? [marks[1]!.length, line.slice(marks[0].length)] : [0, line]
}

const START: Readonly<Record<'quote' | 'unordered-list' | 'ordered-list', (at: number) => string>> = {
  quote: () => '>', 'unordered-list': () => '*', 'ordered-list': (at) => `${at + 1}.`,
}

/** Which list a line starts, when the caret stands before its mark. */
function listOf(line: string): NoteFormat | null {
  if (/^\s*\d+\.\s/.test(line)) return 'ordered-list'
  return /^\s*[*\-+]\s/.test(line) ? 'unordered-list' : null
}

/** Makes the selected lines a quote or a list, changes one list to the other, or takes the marks away. */
export function toggleLines(text: NoteText, format: 'quote' | 'unordered-list' | 'ordered-list'): void {
  const from = text.getCursor('from')
  const marks = format === 'quote' ? /^(\s*)>\s+/ : LIST
  const first = text.getLine(from.line)
  const on = text.formatsAt(from).has(format) || (format === 'quote' ? marks.test(first) : listOf(first) === format)
  eachLine(text, (line, at) => {
    if (on) return line.replace(marks, '$1')
    const item = format === 'quote' ? null : LIST.exec(line)
    const start = START[format](at)
    return item ? item[1]! + start + item[2]! + line.slice(item[0].length) : `${start} ${line}`
  })
}

/** Puts an empty address behind the selection, or takes the link around the caret away. */
export function toggleLink(text: NoteText, format: 'link' | 'image'): void {
  const from = text.getCursor('from')
  const to = text.getCursor('to')
  const open = format === 'image' ? '![' : '['
  text.operation(() => {
    if (text.formatsAt(from).has(format)) {
      const line = text.getLine(from.line)
      const before = line.slice(0, from.ch)
      const start = before.lastIndexOf(open)
      const rest = line.slice(from.ch).replace(/\]\(.*?\)/, '')
      if (start < 0) return
      replaceLine(text, from.line, before.slice(0, start) + before.slice(start + open.length) + rest)
      text.setSelection(moved(from, -open.length), to.line === from.line ? moved(to, -open.length) : to)
      return
    }
    const selected = text.getSelection()
    const start = text.indexFromPos(from) + open.length
    text.replaceSelection(`${open}${selected}](https://)`)
    text.setSelection(text.posFromIndex(start), text.posFromIndex(start + selected.length))
  })
  text.focus()
}

/** Takes the marks of headings, lists and quotes off the selected lines. */
export function clearLines(text: NoteText): void {
  eachLine(text, (line) => line.replace(/^ *(?:[# ]+|\*|-|[> ]+|\d+[.)]) */, ''))
}

const FENCE = /^ {0,3}(?:`{3,}|~{3,})/

/** Makes the selection code, or takes that away from the text around the caret. */
export function toggleCode(text: NoteText): void {
  const from = text.getCursor('from')
  const to = text.getCursor('to')
  const inside = text.formatsAt(from).has('code') || FENCE.test(text.getLine(from.line))
  text.operation(() => {
    if (text.inCodeSpan(from)) {
      const line = text.getLine(from.line)
      const before = line.slice(0, from.ch)
      const start = before.lastIndexOf('`')
      replaceLine(text, from.line, before.slice(0, start) + before.slice(start + 1) + line.slice(from.ch).replace('`', ''))
      text.setSelection(moved(from, -1), to.line === from.line ? moved(to, -1) : to)
    } else if (inside) {
      takeFences(text, from.line)
    } else if (from.line !== to.line || (from.ch === to.ch && from.ch === 0)) {
      const last = from.line !== to.line && to.ch === 0 ? to.line - 1 : to.line
      text.replaceRange('\n```', { line: last, ch: Infinity })
      text.replaceRange('```\n', { line: from.line, ch: 0 })
      text.setSelection({ line: from.line + 1, ch: 0 }, { line: last + 1, ch: Infinity })
    } else {
      const start = text.indexFromPos(from) + 1
      const selected = text.getSelection()
      text.replaceSelection(`\`${selected}\``)
      text.setSelection(text.posFromIndex(start), text.posFromIndex(start + selected.length))
    }
  })
  text.focus()
}

/** The block around the line is a sample between two fences, or one that is indented. */
function takeFences(text: NoteText, at: number): void {
  const coded = (line: number) => line >= 0 && line < text.lineCount() && text.formatsAt({ line, ch: Infinity }).has('code')
  let first = at
  let last = at
  while (!FENCE.test(text.getLine(first)) && coded(first - 1)) first -= 1
  if (!FENCE.test(text.getLine(first))) {
    while (coded(last + 1)) last += 1
    for (let line = first; line <= last; line += 1) replaceLine(text, line, text.getLine(line).replace(/^(?: {1,4}|\t)/, ''))
    return
  }
  // The caret can stand on the second fence.
  if (first === at && coded(at - 1) && !coded(at + 1)) {
    do first -= 1
    while (first > 0 && !FENCE.test(text.getLine(first)))
  } else {
    do last += 1
    while (last < text.lastLine() && !FENCE.test(text.getLine(last)))
  }
  if (FENCE.test(text.getLine(last))) text.replaceRange('', { line: last - 1, ch: Infinity }, { line: last, ch: Infinity })
  text.replaceRange('', { line: first, ch: 0 }, { line: first + 1, ch: 0 })
}

const ITEM = /^(\s*)(>[> ]*|[*+-] \[[x ]\]\s|[*+-]\s|(\d+)([.)]))(\s*)/
const EMPTY_ITEM = /^(\s*)(>[> ]*|[*+-] \[[x ]\]|[*+-]|(\d+)[.)])(\s*)$/

/** Enter in a list or a quote starts the next item. In an empty item it ends the list. False: no item stands here. */
export function continueList(text: NoteText): boolean {
  const caret = text.getCursor()
  const line = text.getLine(caret.line)
  const item = ITEM.exec(line)
  if (!item || text.getSelection() || !line.slice(0, caret.ch).trim() || text.formatsAt(caret).has('code')) return false
  text.operation(() => {
    if (EMPTY_ITEM.test(line)) {
      replaceLine(text, caret.line, '')
      text.replaceSelection('\n', 'type')
      return
    }
    const [, indent, mark, number, sign, space] = item
    const next = number ? `${Number(number) + 1}${sign}` : mark!.replace('x', ' ')
    text.replaceSelection(`\n${indent}${next}${space}`, 'type')
    if (number) countOn(text, caret.line + 1, indent!, Number(number) + 1)
  })
  return true
}

/** The items after a new one get the next numbers. */
function countOn(text: NoteText, from: number, indent: string, number: number): void {
  let next = number
  for (let line = from + 1; line < text.lineCount(); line += 1) {
    const item = ITEM.exec(text.getLine(line))
    if (!item || item[1]!.length < indent.length) return
    if (item[1]!.length > indent.length) {
      if (line === from + 1) return
      continue
    }
    if (!item[3]) return
    next += 1
    const start = item[1]!.length
    text.replaceRange(String(next), { line, ch: start }, { line, ch: start + item[3].length })
  }
}
