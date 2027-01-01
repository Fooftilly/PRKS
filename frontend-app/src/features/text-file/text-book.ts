/**
 * A Markdown or text file for the reader of e-books: its parts, headings and lines.
 *
 * Markdown becomes HTML by the rules of the notes, sanitizer included, and
 * `openSection` then makes each allowed element of it again, as for a book.
 */
import type { Token, Tokens } from 'marked'
import { mathToMarkup } from '../../note-markdown/math'
import { noteBlocks, renderNoteMarkdown } from '../../note-markdown/render'
import type { Book, ContentsEntry } from '../book/package'
import { NOT_COUNTED } from '../book/section'
import { BookProblem } from '../book/zip'
import { decodeText } from './decode'

/** About as much text as the page lays out at once without a wait. A shorter file is one part. */
const PART = 300_000
/** A part is never longer, also without a blank line: the page lays it out at once. */
const MOST = PART * 3
const HEADING = /^ {0,3}#{1,6}[ \t]/
/** The line under the names of the columns of a table. */
const COLUMNS = /^ {0,3}(?=.*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
/** The signs of the quotations and list entries that a line opens or goes on with. */
const BOXES = /^(?: *>[ \t]?| *(?:[-+*]|\d{1,9}[.)])[ \t]+)*/
const QUOTES = /^(?: {0,3}>[ \t]?)*/
const LIST = /[-+*.)][ \t]/
const quotesOf = (line: string) => QUOTES.exec(line)![0].length
/** The spaces before the first word, after the signs of a quotation. */
const indentOf = (line: string) => Math.max(0, line.slice(quotesOf(line)).search(/\S/))
const isBlank = (line: string) => !line.slice(quotesOf(line)).trim()
const withoutIndent = (line: string, width: number) => {
  const quoted = quotesOf(line)
  return line.slice(0, quoted) + line.slice(quoted + Math.min(indentOf(line), width))
}
/** The start of a block of code; words between two such signs are code inside a line. */
const FENCE = /^( *)(`{3,}(?!`)(?!.*`)|~{3,})/

/** A block of code that is open. */
interface Fence {
  readonly signs: string
  /** Its first line, without its boxes when they have a list. */
  readonly opened: string
  /** What each line of it starts with in a next part: only a quotation goes on there. */
  readonly quoted: string
  /** What stands before its lines here. */
  readonly pad: string
  /** Finds what stands before its lines. */
  readonly inside: RegExp
}

/** `deep`: where the text of the last list entry starts. */
function fenceOn(line: string, deep: number): Fence | null {
  const boxes = BOXES.exec(line)![0]
  const [all, space, signs] = FENCE.exec(line.slice(boxes.length)) ?? []
  if (all === undefined || (space!.length > 3 && boxes.length + space!.length > deep + 3)) return null
  const more = Math.max(0, Math.min(boxes.length + space!.length, deep) - boxes.length)
  const indent = (width: number) => `(?: {${width}}| {0,3}\\t)`
  const inside = (boxes.match(/ *>[ \t]?| *[^ \t>]+[ \t]+/g) ?? []).map((box) => (box.includes('>') ? ' *>[ \\t]?' : indent(box.length))).join('')
    + (more ? indent(more) : '')
  const listed = more > 0 || LIST.test(boxes)
  return {
    signs: signs!, opened: listed ? line.slice(boxes.length + more) : line, quoted: listed ? '' : boxes,
    pad: boxes.replace(/[^>\s]/g, ' ') + ' '.repeat(more), inside: new RegExp(`^${inside}`),
  }
}

interface Part {
  readonly text: string
  /** The number of its first line, from 1. */
  readonly line: number
}

/** Cuts at the end of a line; a line that is longer than a part is cut inside. */
export function plainParts(text: string, size = PART): Part[] {
  const parts: Part[] = []
  let line = 1
  for (let from = 0; from < text.length || !parts.length;) {
    let to = text.length
    if (to - from > size * 1.5) {
      const end = text.indexOf('\n', from + size) + 1
      to = end && end <= from + size * 2 ? end : from + size
      // Never between the two halves of one sign.
      if (/[\uD800-\uDBFF]/.test(text[to - 1]!)) to += 1
    }
    const part = text.slice(from, to)
    parts.push({ text: part, line })
    line += part.split('\n').length - 1
    from = to
    if (from >= text.length) break
  }
  return parts
}

interface Heading { readonly level: number; readonly label: string; readonly part: number }

function decoded(text: string): string {
  if (!text.includes('&')) return text
  return new DOMParser().parseFromString(`<p>${text.replace(/</g, '&lt;')}</p>`, 'text/html').body.textContent
}

/** What a heading shows, without its signs of Markdown. */
const wordsOf = (tokens: readonly Token[]): string => tokens.map((token) => {
  if (token.type === 'html') return ''
  if (token.type === 'br') return ' '
  if (token.type === 'codespan' || token.type === 'escape') return token.text
  return 'tokens' in token && token.tokens ? wordsOf(token.tokens) : decoded(String('text' in token ? token.text : token.raw))
}).join('')

/** The blocks of a text in their order, also those in a quotation or a list. */
const blocksOf = (tokens: readonly Token[]): Token[] => tokens.flatMap((token) => [
  token,
  ...(token.type === 'blockquote' ? blocksOf(token.tokens ?? []) : []),
  ...(token.type === 'list' ? (token as Tokens.List).items.flatMap((item) => blocksOf(item.tokens)) : []),
])

/** A line in pieces that end with a space where there is one, never between the two halves of one sign. */
function pieces(line: string, size: number): string[] {
  const found: string[] = []
  let from = 0
  while (line.length - from > size) {
    const space = line.lastIndexOf(' ', from + size - 1) + 1
    let to = space > from ? space : from + size
    if (/[\uD800-\uDBFF]/.test(line[to - 1]!)) to += 1
    found.push(line.slice(from, to))
    from = to
  }
  return [...found, line.slice(from)]
}

/** The parts of a Markdown text and its headings. Only a block of code or a table that is longer than `most` goes on in a next part, as one of its own. */
export function markdownParts(text: string, size = PART, most = MOST): { parts: string[]; headings: Heading[]; definitions: string[][]; written: boolean[][]; numbers: ReadonlyMap<number, number> } {
  const parts: string[] = []
  /** The number of the first entry in each part that goes on with a numbered list. */
  const numbers = new Map<number, number>()
  let lines: string[] = []
  let long = 0
  let fence: Fence | null = null
  /** This part has only the lines of `fence`, without their boxes. */
  let bare = false
  let deep = 0
  /** The names of the columns of the table that goes on, with the line under them. */
  let columns: string[] = []
  /** The line of this part where they stand. */
  let named = 0
  /** How far the list entry of that table moves its lines to the right. */
  let inset = 0
  /** How far list entries of an earlier part move the lines here to the right. This part does not have them. */
  let lost = 0
  /** The same for the lines of `fence`. */
  let lostOfFence = 0
  const cut = () => {
    if (lines.length) parts.push(lines.join('\n'))
    lines = []
    long = 0
  }
  /** Cuts before the last entry of a list, so that it stays whole. False when the text does not end in a list. */
  const cutList = (): boolean => {
    const whole = lines.join('\n')
    const tokens = noteBlocks().lexer.blockTokens(whole)
    if (tokens.at(-1)?.type === 'space') tokens.pop()
    const list = tokens.at(-1)
    if (list?.type !== 'list') return false
    const { items, ordered, start } = list as Tokens.List
    // The parser leaves out the spaces at the end of a list.
    const entry = items.at(-1)!.raw.trimEnd()
    const at = whole.trimEnd().length - entry.length
    const last = whole.slice(at)
    if (items.length < 2 || last.length > most / 3 || !last.startsWith(entry)) return false
    const before = tokens.length === 1 ? numbers.get(parts.length) : undefined
    lines = whole.slice(0, at).replace(/\n$/, '').split('\n')
    cut()
    if (ordered) numbers.set(parts.length, (before ?? Number(start)) + items.length - 1)
    lines = last.split('\n')
    long = last.length
    return true
  }
  /** The next part starts inside a list entry: with `next`, or with what follows an empty line. */
  const leaveList = (next: string) => {
    const within = Math.max(0, deep - quotesOf(next))
    if (fence) lost = lostOfFence + fence.pad.length - quotesOf(fence.pad)
    else if (columns.length) lost += inset
    else lost += isBlank(next) ? within : Math.min(indentOf(next), within)
    deep = 0
    inset = 0
  }
  const cutAnywhere = (next: string, goesOn = next) => {
    // A quotation, a list and some others end a table without an empty line.
    if (columns.length && blocksOf(noteBlocks().lexer.blockTokens([...columns, ...[...lines.slice(named + columns.length), next].map((line) => withoutIndent(line, inset))].join('\n'))).at(-1)?.type !== 'table') columns = []
    if (fence) {
      lines.push((bare ? fence.quoted : fence.pad) + fence.signs)
      bare = true
    }
    cut()
    leaveList(goesOn)
    if (fence) lines.push(fence.opened)
    named = lines.length
    lines.push(...columns)
    long = columns.join('\n').length
  }
  for (const written of text.split('\n')) {
    const indent = isBlank(written) ? Infinity : indentOf(written)
    let whole = withoutIndent(written, lostOfFence)
    // The end of its quotation or list entry ends the code too.
    if (fence && (indent < lostOfFence || !fence.inside.test(whole)) && (whole.trim() || fence.pad.includes('>'))) {
      if (bare || indent < lostOfFence) lines.push(fence.quoted + fence.signs)
      fence = null
      bare = false
    }
    if (!fence) {
      lost = Math.min(lost, indent)
      whole = withoutIndent(written, lost)
    }
    let line = whole
    let own = whole
    let mark = false
    if (fence) {
      own = whole.replace(fence.inside, '')
      const end = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(own)?.[1]
      if (bare) line = fence.quoted + own
      if (end?.startsWith(fence.signs)) {
        fence = null
        bare = false
        mark = true
      }
    } else {
      fence = fenceOn(whole, deep)
      lostOfFence = lost
      mark = Boolean(fence)
      const boxes = BOXES.exec(whole)![0]
      if (LIST.test(boxes)) deep = boxes.length
      else if (!isBlank(whole)) deep = Math.min(deep, quotesOf(whole) + indentOf(whole))
    }
    const heading = !fence && !mark && HEADING.test(line)
    const quoted = quotesOf(line)
    if (fence || mark || heading || isBlank(line) || indentOf(line) < inset) columns = []
    if (!fence && !mark && long > size && (heading || (long > size * 2 && !line.trim()))) {
      if (heading || !cutList()) {
        cut()
        leaveList(line)
        line = withoutIndent(written, lost)
      }
    } else if (!mark && lines.length && long + line.length > most) {
      if (fence || columns.length || !cutList()) cutAnywhere(line)
      if (fence) line = fence.quoted + own
      else line = withoutIndent(written, lost)
    }
    const [first, ...rest] = line.length > most / 2 ? pieces(line, Math.floor(most / 3)) : [line]
    lines.push(first!)
    for (const piece of rest) {
      cutAnywhere(piece, '')
      lines.push((fence?.quoted ?? '') + piece)
    }
    long += (rest.at(-1) ?? line).length + 1
    const names = lines.at(-2)
    if (fence || columns.length || !names?.includes('|') || names.length + line.length >= most / 3) continue
    inset = Math.max(0, Math.min(indentOf(line), deep - quoted))
    if (COLUMNS.test(withoutIndent(line, inset).slice(quoted))) {
      // The next part has the table without the sign of its list entry.
      columns = [names.replace(BOXES, (boxes) => boxes.replace(/[^>\s]/g, ' ')), line].map((own) => withoutIndent(own, inset))
      named = lines.length - 2
    }
  }
  cut()
  // The parser of the notes, so that these are the headings that the part shows.
  const definitions: string[][] = []
  const read = parts.map((own) => {
    const { lexer, definitions: definitionsOf } = noteBlocks()
    const tokens = lexer.blockTokens(own)
    definitions.push(definitionsOf(tokens))
    return { lexer, tokens: blocksOf(tokens) }
  })
  const links: typeof read[number]['lexer']['tokens']['links'] = Object.assign({}, ...read.map(({ lexer }) => lexer.tokens.links).reverse())
  /** In each part, for each heading in its order: whether it is Markdown, and not HTML. */
  const written = read.map(({ tokens }) => tokens.flatMap((token) => (token.type === 'heading' ? [true]
    : token.type === 'html' ? Array<boolean>(token.raw.match(/<h[1-6][\s>]/gi)?.length ?? 0).fill(false) : [])))
  const headings = read.flatMap(({ lexer, tokens }, part) => {
    lexer.tokens.links = links
    return tokens.flatMap((token) => (token.type === 'heading'
      ? [{ level: Number(token.depth), label: wordsOf(lexer.inlineTokens(String(token.text))).trim(), part }] : []))
  })
  return { parts: parts.length ? parts : [''], headings, definitions, written, numbers }
}

/** Gives the headings on the page their names. One that the file wrote as HTML is not among the contents. */
function nameHeadings(shown: readonly Element[], own: readonly ContentsEntry[], written: readonly boolean[]): void {
  let next = 0
  if (written.length === shown.length) {
    shown.forEach((element, at) => { if (written[at]) element.id = own[next++]!.id })
    return
  }
  // A line break in a heading is no letter of its text.
  const letters = (text: string) => slug(text).replace(/-/g, '')
  for (const element of shown) {
    const same = (entry: ContentsEntry) => entry.level === Number(element.localName[1]) && letters(entry.label) === letters(element.textContent)
    const at = shown.length === own.length ? next : own.findIndex((entry, index) => index >= next && same(entry))
    if (at < 0) continue
    element.id = own[at]!.id
    next = at + 1
  }
}

/** The name of a heading in an address, as other programs make it. */
const slug = (label: string) => label.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').trim().replace(/\s+/g, '-')

const partName = (number: number) => String(number + 1)
function idOf(address: string): string {
  try {
    return decodeURIComponent(address.slice(1))
  } catch {
    return address.slice(1)
  }
}

/** The numbers of the footnotes and the ways back: buttons in a note, links of the reader here. */
function linkFootnotes(read: Document): void {
  const placed = new Set<string>()
  const link = (button: Element, id: string, to: string) => {
    const made = read.createElement('a')
    made.href = `#${to}`
    if (!placed.has(id)) made.id = id
    placed.add(id)
    made.title = button.getAttribute('aria-label') ?? ''
    made.textContent = button.textContent
    button.replaceWith(made)
    return made
  }
  for (const button of read.querySelectorAll('[data-prks-footnote]')) {
    const number = button.getAttribute('data-prks-footnote')!
    link(button, `prks-footnote-ref-${number}`, `prks-footnote-${number}`).setAttribute('epub:type', 'noteref')
  }
  for (const button of read.querySelectorAll('[data-prks-footnote-back]')) {
    const number = button.getAttribute('data-prks-footnote-back')!
    link(button, `prks-footnote-back-${number}`, `prks-footnote-ref-${number}`)
  }
  for (const note of read.querySelectorAll('[data-prks-footnote-text]')) note.id = `prks-footnote-${note.getAttribute('data-prks-footnote-text')!}`
}

/** How many characters a part shows at most: its own, and those of the footnotes that it takes from other parts. */
function sizeOf(own: string, notes: ReadonlyMap<string, string>, ownNotes: readonly string[]): number {
  const seen = new Set(ownNotes.map(noteName))
  let size = own.length
  const read = [own]
  // A footnote can cite the next one, so the list grows while it is read.
  for (const text of read) {
    for (const [, name] of text.matchAll(/\[\^([^\]\s]+)\]/g)) {
      const note = seen.has(name) ? undefined : notes.get(name!)
      seen.add(name)
      if (note === undefined) continue
      size += note.length + 1
      read.push(note)
    }
  }
  return size
}
const noteName = (definition: string) => /^\[\^([^\]\s]+)\]:/.exec(definition)?.[1]

function markdownBook(text: string) {
  // Other programs put facts about a note above it. Markdown would read them as a heading.
  const whole = text.replace(/^---\n([^]*?)\n(?:---|\.\.\.)[ \t]*(?=\n|$)/, (_all, facts: string) => `~~~yaml\n${facts}\n~~~`)
  const { parts, headings, definitions, written, numbers } = markdownParts(whole)
  const notes = new Map<string, string>()
  for (const defined of definitions.flat()) {
    const name = noteName(defined)
    if (name !== undefined && !notes.has(name)) notes.set(name, defined)
  }
  const taken = new Map<string, number>()
  const idFor = (name: string) => {
    let id = name
    for (let count = taken.get(name) ?? 0; taken.has(id); id = `${name}-${count}`) taken.set(name, count += 1)
    taken.set(id, 0)
    return id
  }
  const contents: (ContentsEntry & { part: number })[] = headings.map(({ level, label, part }) => (
    // Without an id, the entry would lead to the start of the part.
    { label, level, part, section: part, id: idFor(slug(label) || 'heading') }))
  return {
    parts, contents,
    sizes: parts.map((own, number) => sizeOf(own, notes, definitions[number] ?? [])),
    async read(number: number): Promise<Document> {
      const own = parts[number]!
      // Of two definitions with one name the first one of the file counts.
      const whole = [...definitions.slice(0, number).flat(), own, ...definitions.slice(number + 1).flat()].join('\n\n')
      const read = new DOMParser().parseFromString(renderNoteMarkdown(whole), 'text/html')
      const goesOn = numbers.get(number)
      if (goesOn !== undefined) read.querySelector('ol')?.setAttribute('start', String(goesOn))
      const mine = contents.filter(({ part }) => part === number)
      nameHeadings([...read.querySelectorAll('h1, h2, h3, h4, h5, h6')], mine, written[number] ?? [])
      for (const link of parts.length > 1 ? read.querySelectorAll('a[href^="#"]') : []) {
        const address = link.getAttribute('href')!
        const id = idOf(address)
        const there = mine.some((one) => one.id === id) ? undefined : contents.find((one) => one.id === id)
        if (there) link.setAttribute('href', partName(there.part) + address)
      }
      for (const box of read.querySelectorAll('input[type="checkbox"]')) box.replaceWith(box.hasAttribute('checked') ? '☑ ' : '☐ ')
      linkFootnotes(read)
      for (const formula of await mathToMarkup(read)) NOT_COUNTED.add(formula)
      return read
    },
  }
}

function plainBook(text: string) {
  const parts = plainParts(text)
  return {
    parts, sizes: parts.map((part) => part.text.length), contents: [], lines: parts.map(({ line }) => line),
    read(number: number): Document {
      const read = document.implementation.createHTMLDocument()
      read.body.dir = 'auto'
      // One by one: a part can have more lines than a call takes arguments.
      for (const line of parts[number]!.text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        const row = read.createElement('div')
        row.className = 'line'
        row.textContent = line
        read.body.append(row)
      }
      return read
    },
  }
}

export async function openText(file: Blob, format: 'md' | 'txt'): Promise<Book> {
  const { text } = decodeText(new Uint8Array(await file.arrayBuffer()))
  const clean = text.replace(/\r\n?/g, '\n').replace(/\0/g, ' ')
  const { parts, sizes, ...book } = format === 'md' ? markdownBook(clean) : plainBook(clean)
  const sections = parts.map((_part, number) => ({ name: partName(number), step: 0 }))
  return {
    ...book, sections, language: '', spineStep: 0, pages: [], fixed: false, mediaType: () => '', format, text: clean,
    zip: {
      sizeOf: (name) => sizes[Number(name) - 1] ?? 0,
      // A picture beside the file is not in it.
      bytes: () => Promise.reject(new BookProblem('damaged')),
    },
  }
}
