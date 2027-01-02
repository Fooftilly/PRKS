import { selectedLines } from '../note-markdown/tasks'
import type { CodeBlock, NoteFormat, NoteText } from './types'

const LIST = /^(\s*)(?:[*+-]|\d+[.)])(\s+)/

function replaceLine(text: NoteText, line: number, next: string): void {
  text.replaceRange(next, { line, ch: 0 }, { line, ch: Infinity })
}

function eachLine(text: NoteText, change: (source: string, at: number) => string): void {
  const { from: first, to: last } = selectedLines(text)
  text.operation(() => {
    for (let line = first; line <= last; line += 1) replaceLine(text, line, change(text.getLine(line), line - first))
  })
  text.focus()
}

type Range = Readonly<{ from: number; to: number }>

/** Takes the marks away and keeps the selection on its words. */
function takeMarks(text: NoteText, marks: readonly Range[]): void {
  const [from, to] = (['from', 'to'] as const).map((side) => {
    const place = text.indexFromPos(text.getCursor(side))
    return marks.reduce((left, mark) => left - Math.max(0, Math.min(mark.to, place) - mark.from), place)
  })
  for (const mark of [...marks].reverse()) text.replaceRange('', text.posFromIndex(mark.from), text.posFromIndex(mark.to))
  text.setSelection(text.posFromIndex(from!), text.posFromIndex(to!))
}

/** Puts marks around the selection, which stays on its words. */
function wrap(text: NoteText, before: string, after: string): void {
  const start = text.indexFromPos(text.getCursor('from')) + before.length
  const words = text.getSelection()
  text.replaceSelection(before + words + after)
  text.setSelection(text.posFromIndex(start), text.posFromIndex(start + words.length))
}

/** Makes the selection bold or italic, or takes that away from the text around the caret. */
export function toggleMark(text: NoteText, format: 'bold' | 'italic'): void {
  const mark = format === 'bold' ? '**' : '*'
  const from = text.getCursor('from')
  const around = text.formatsAt(from).has(format)
  text.operation(() => {
    takeMarks(text, text.marksOf(format, from, around ? undefined : text.getCursor('to')))
    if (!around) wrap(text, mark, mark)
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
  if (/^\s*\d+[.)]\s/.test(line)) return 'ordered-list'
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
  text.operation(() => {
    if (text.formatsAt(from).has(format)) takeMarks(text, text.marksOf(format, from))
    else wrap(text, format === 'image' ? '![' : '[', '](https://)')
  })
  text.focus()
}

/** Takes the marks of headings, lists and quotes off the selected lines. */
export function clearLines(text: NoteText): void {
  eachLine(text, (line) => line.replace(/^ *(?:#{1,6}(?: +|$)|[*+-] +|(?:> *)+|\d+[.)] +)/, ''))
}

/** Makes the selection code, or takes that away from the text around the caret. */
export function toggleCode(text: NoteText): void {
  const from = text.getCursor('from')
  const to = text.getCursor('to')
  const block = text.codeBlockAt(from.line)
  text.operation(() => {
    if (text.inCodeSpan(from)) {
      takeMarks(text, text.marksOf('code', from))
    } else if (block) {
      takeBlock(text, block)
    } else if (from.line !== to.line || (from.ch === to.ch && from.ch === 0)) {
      const last = from.line !== to.line && to.ch === 0 ? to.line - 1 : to.line
      text.replaceRange('\n```', { line: last, ch: Infinity })
      text.replaceRange('```\n', { line: from.line, ch: 0 })
      text.setSelection({ line: from.line + 1, ch: 0 }, { line: last + 1, ch: Infinity })
    } else wrap(text, '`', '`')
  })
  text.focus()
}

function takeBlock(text: NoteText, { first, last, fences }: CodeBlock): void {
  if (!fences.length) {
    for (let line = first; line <= last; line += 1) replaceLine(text, line, text.getLine(line).replace(/^(?: {1,4}|\t)/, ''))
    return
  }
  for (const { line, ch } of [...fences].reverse()) {
    // A fence can stand behind the mark of a list item, which stays.
    const alone = /^[\s>]*$/.test(text.getLine(line).slice(0, ch))
    if (!alone) text.replaceRange('', { line, ch }, { line, ch: Infinity })
    else if (line > first) text.replaceRange('', { line: line - 1, ch: Infinity }, { line, ch: Infinity })
    else text.replaceRange('', { line, ch: 0 }, { line: line + 1, ch: 0 })
  }
}

const ITEM = /^(\s*)(>[> ]*|[*+-](?=\s)|(\d+)([.)])(?=\s))(\s*)(\[[xX ]\]\s+)?/
const EMPTY_ITEM = /^\s*(?:>[> ]*|(?:[*+-]|\d+[.)])(?:\s+\[[xX ]\])?)$/

/** Enter in a list or a quote starts the next item. In an empty item it ends the list. False: no item stands here. */
export function continueList(text: NoteText): boolean {
  const caret = text.getCursor()
  const line = text.getLine(caret.line)
  const item = ITEM.exec(line)
  if (!item || text.getSelection() || !line.slice(0, caret.ch).trim() || text.inCodeSpan(caret) || text.codeBlockAt(caret.line)) return false
  text.operation(() => {
    if (EMPTY_ITEM.test(line.trimEnd())) {
      replaceLine(text, caret.line, '')
      text.replaceSelection('\n', 'type')
      return
    }
    const [, indent, mark, number, sign, space, task] = item
    const next = number ? `${Number(number) + 1}${sign}` : mark
    const box = task && !mark!.startsWith('>') ? '[ ] ' : ''
    text.replaceSelection(`\n${indent}${next}${space}${box}`, 'type')
    if (number) countOn(text, caret.line + 1, indent!, Number(number) + 1)
  })
  return true
}

/** The items after a new one get the next numbers. A number that is higher already was chosen, and stays. */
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
    if (Number(item[3]) >= next) continue
    const start = item[1]!.length
    text.replaceRange(String(next), { line, ch: start }, { line, ch: start + item[3].length })
  }
}
