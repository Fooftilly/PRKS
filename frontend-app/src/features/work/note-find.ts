import { serbianLatin } from '../../serbian-script'

interface Position { line: number; ch: number }

/** Only the active Work's EasyMDE session supplies this handle. */
export interface NoteEditor {
  isPreviewActive(): boolean
  togglePreview(): void
  options?: { previewRender?(text: string): string }
  codemirror: {
    getValue(): string
    getCursor(): Position
    getRange(from: Position, to: Position): string
    getTokenAt(position: Position, precise: boolean): { type: string | null }
    getScrollInfo(): { top: number; left: number; clientHeight: number }
    posFromIndex(offset: number): Position
    charCoords(position: Position, mode: 'local'): { top: number; bottom: number }
    markText(from: Position, to: Position, options: { className: string }): { clear(): void }
    scrollTo(left: number | null, top: number): void
    scrollIntoView(position: Position, margin: number): void
    setCursor(position: Position): void
    getSelection(): string
    replaceRange(text: string, from: Position, to: Position): void
    focus(): void
    replaceRange(text: string, from: Position, to: Position): void
    indexFromPos(position: Position): number
    addLineWidget(line: number, node: HTMLElement, options?: object): { clear(): void; changed(): void }
    refresh(): void
    on(event: 'change', callback: () => void): void
    off(event: 'change', callback: () => void): void
  }
}

export interface NoteMatch { from: number; to: number }

/** By way of the capital, `ς` and `σ` are one letter. */
function lower(letter: string): string {
  const capital = letter.toUpperCase()
  return (capital.length === letter.length ? capital : letter).toLowerCase()
}

/** The dot below an Indian letter or the voice mark of a Japanese one makes another letter of it. */
const OTHER_LETTER = /[\u093c\u09bc\u0a3c\u0abc\u0b3c\u0cbc\u3099\u309a]/

/** Case and accents do not count, and Serbian Cyrillic reads as Latin. `starts` and `ends` give the place of each folded letter in the text. */
function fold(text: string) {
  const starts: number[] = []
  const ends: number[] = []
  let folded = ''
  let at = 0
  for (const letter of text) {
    const end = at + letter.length
    // Only the accents go: a Korean syllable or a voiced Japanese letter stays one letter.
    const plain = serbianLatin(lower(letter)).normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replaceAll('đ', 'd')
    for (let part = 0; part < plain.length; part += 1) {
      starts.push(at)
      ends.push(end)
    }
    // An accent written as its own letter belongs to the letter before it.
    if (!plain && ends.length) ends[ends.length - 1] = end
    folded += plain
    at = end
  }
  return { folded, starts, ends }
}

/** Finds literal text in one note. Matches do not overlap, and count in CodeMirror's UTF-16 offsets. */
export function noteFinder(text: string) {
  let any: ReturnType<typeof fold> | undefined
  return (query: string, asTyped: boolean): NoteMatch[] => {
    const found: NoteMatch[] = []
    if (asTyped) {
      if (query) for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) found.push({ from: at, to: at + query.length })
      return found
    }
    const needle = fold(query).folded
    if (!needle) return found
    any ??= fold(text)
    const { folded, starts, ends } = any
    for (let at = folded.indexOf(needle); at >= 0;) {
      const end = at + needle.length
      const whole = starts[at - 1] !== starts[at] && starts[end] !== starts[end - 1] && !OTHER_LETTER.test(folded[end] ?? '')
      if (whole) found.push({ from: starts[at]!, to: ends[end - 1]! })
      at = folded.indexOf(needle, whole ? end : at + 1)
    }
    return found
  }
}

export function noteWordCount(text: string): number {
  return text.match(/[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0
}

/** The same hash headings EasyMDE inserts. Let the editor distinguish
 * Markdown from fenced samples, including fences above the viewport. */
export function noteHeadings(text: string, cm: NoteEditor['codemirror']) {
  const rows: { line: number; level: number; title: string }[] = []
  for (const [line, source] of text.split('\n').entries()) {
    const match = /^( {0,3})(#{1,6})[ \t]+(.+)/.exec(source)
    if (!match) continue
    const token = cm.getTokenAt({ line, ch: match[1].length + 1 }, true)
    if (!token.type?.split(' ').includes('header')) continue
    // The template of the chapters ends each heading with a link to its page.
    const named = match[3].replace(/(?<=\S)[ \t]+\[\[work:[^\]|#]+#page=\d+(?:\|[^\]]*)?\]\][ \t]*$/, '')
    const title = named.replace(/(?:^|[ \t])#+$/, '').trim()
    if (title) rows.push({ line, level: match[2].length, title })
  }
  return rows
}
