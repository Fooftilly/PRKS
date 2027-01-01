import { codeLines, noteLines } from '../../note-markdown/code-blocks'
import { INLINE_FORMULA, LONG_FORMULA } from '../../note-markdown/formulas'
import { mapInlines, plain, type Block, type Inline } from './model'
import { readNoteHtml } from './read-html'

/** What a `[[…]]` of a note names. */
export interface NoteLink {
  /** What the writer called it, or the name of the record. Empty for a file without a name of its own in the note. */
  readonly text: string
  /** The old title that the note holds for a file. Used when the file is gone. */
  readonly oldTitle?: string
  readonly work?: string
  readonly annotation?: string
  /** The file that the link names beside its annotation: copies of a PDF hold the same ids. */
  readonly file?: string
  /** The page in the PDF, from 0. */
  readonly pageIndex?: number
  /** The last page of a place that goes over several. */
  readonly lastPageIndex?: number
  /** The printed page or pages, when the PDF that PRKS has now cannot tell them. */
  readonly page?: string
  /** Whether `page` counts pages of the PDF, as it has no printed ones. */
  readonly pageCounted?: boolean
  /** A moment in a video or a recording, such as 12:34. */
  readonly time?: string
}

export interface NotePart {
  readonly text: string
  link(inner: string): NoteLink
}

interface SourceFacts {
  readonly title: string
  /** The citation style that the file names, or ''. */
  readonly style: string
}

export type NoteSource = SourceFacts & NotePart

/** One document of several texts. Each is read alone, so that a mistake in one does not change the next. */
export interface PartedSource extends SourceFacts {
  readonly parts: readonly NotePart[]
}

export type DocumentSource = NoteSource | PartedSource

export const partsOf = (source: DocumentSource): readonly NotePart[] => ('parts' in source ? source.parts : [source])

export interface ReadNote {
  /** The note with a word that nobody can guess in the place of each link. The descriptions of `blocks` have it too. */
  readonly marked: string
  readonly word: RegExp
  readonly links: readonly NoteLink[]
  readonly blocks: readonly Block[]
  readonly pictures: readonly string[]
}

/** A code span, which stays as it is, or a link. Neither goes over an empty line. Before them the last line of a
 * quote that PRKS made from a highlight: all of it is a citation, which the style of the document replaces. */
const LINK = /(?<=^>[ \t]*)\(\[\[(pdf:[^\]|\n]+@W-[\w-]+)\|([^\]|\n]+)\]\]\)(?=[ \t]*$(?!\n>))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\3(?!`)|\[\[((?:(?!\[\[|\]\]|\n[ \t]*\n)[^])+)\]\]/gm

export function readNote(source: DocumentSource): ReadNote {
  const secret = `prks${Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('')}`
  const word = new RegExp(`${secret}y(\\d+)y`, 'g')
  const links: NoteLink[] = []
  const pictures = new Set<string>()
  const read = partsOf(source).map((part) => readPart(part, secret, word, links))
  const blocks = read.flatMap((part) => part.blocks)
  mapInlines(blocks, (inline) => {
    if (inline.kind === 'picture') pictures.add(inline.src)
    return [inline]
  })
  return { marked: read.map(({ marked }, at) => closed(at < read.length - 1 ? withoutOpenFormula(marked) : marked)).join('\n\n'), word, links, blocks, pictures: [...pictures] }
}

/** The signs that open a formula with no end in the text, after all that is not one. */
const OPEN_FORMULA = new RegExp([
  /\\[^]/.source, /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\1(?!`)/.source, LONG_FORMULA, INLINE_FORMULA, /(\$\$)(?=[^$]*$)/.source,
].join('|'), 'g')

/** The text with the signs of a formula that has no end as plain signs: a formula in the next text would end it. */
function withoutOpenFormula(text: string): string {
  const lines = text.split('\n')
  const code = codeLines((at) => lines[at], lines.length - 1)
  return text.replace(OPEN_FORMULA, (found: string, _ticks: string | undefined, open: string | undefined, at: number) =>
    (open && !code[text.slice(0, at).split('\n').length - 1] ? '\\$\\$' : found))
}

/** Elements whose text is no HTML until their end, also when Markdown ended them before. */
const SWALLOWS = ['style', 'script', 'textarea', 'title', 'iframe', 'noframes', 'noembed', 'xmp']

/** The text with an end for a code sample or HTML that would take in what follows it. */
function closed(text: string): string {
  const lines = text.split('\n')
  // The two lines after the text say if a code sample or a comment is still open there.
  const { code } = noteLines((at) => (at < lines.length ? lines[at] : at === lines.length ? '' : 'x'), lines.length + 1)
  let out = text
  if (code[lines.length + 1]) {
    let inside = lines.length
    while (code[inside - 1]) inside -= 1
    const opening = lines[inside - 1] ?? ''
    const fence = /^[ \t]*(?:`{3,}|~{3,})/.exec(opening)?.[0]
    const tag = /^[ \t]*<(pre|script|style|textarea)\b/i.exec(opening)?.[1]
    out += `\n${fence ?? (tag ? `</${tag}>` : '-->')}`
  }
  if (!out.includes('<')) return out
  const next = 'prksnext'
  if (window.prksRenderNoteMarkdown?.(`${out}\n\n${next}`).includes(`<p>${next}</p>`) !== false) return out
  const names = SWALLOWS.filter((name) => out.toLowerCase().includes(`<${name}`))
  return [out, '', '<!-- -->', ...names.map((name) => `\n<${name}></${name}>`)].join('\n')
}

function readPart(source: NotePart, secret: string, word: RegExp, links: NoteLink[]): { marked: string, blocks: Block[] } {
  const text = source.text.replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const code = codeLines((at) => lines[at], lines.length - 1)
  let line = 0
  let from = 0
  const marked = text.replace(LINK, (
    all: string, quoted: string | undefined, label: string | undefined, _ticks: string | undefined, inner: string | undefined, at: number,
  ) => {
    line += text.slice(from, at).split('\n').length - 1
    from = at
    if (quoted && !code[line]) return `${secret}y${links.push({ ...source.link(quoted), text: '', oldTitle: label }) - 1}y`
    if (!inner?.trim() || code[line]) return all
    return `${secret}y${links.push(source.link(inner.replace(/\s+/g, ' ').trim())) - 1}y`
  })
  const html = window.prksRenderNoteMarkdown?.(marked) ?? ''
  const blocks = readNoteHtml(html, (part, marks, href) => part.split(word).flatMap((piece, at): Inline[] => {
    if (at % 2) return [{ kind: 'reference', at: Number(piece), marks }]
    return piece ? [{ ...plain(piece, marks), ...(href ? { href } : {}) }] : []
  }))
  return { marked, blocks }
}
