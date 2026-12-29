import { plain, type Align, type Block, type Inline, type Marks, type TableCell } from './model'

const MARKS: Readonly<Record<string, Marks>> = {
  STRONG: { bold: true }, B: { bold: true }, EM: { italic: true }, I: { italic: true }, DEL: { strike: true },
  CODE: { code: true }, MARK: { mark: true }, SUP: { sup: true }, SUB: { sub: true },
}
const BLOCKS = /^(?:P|DIV|H[1-6]|UL|OL|BLOCKQUOTE|PRE|TABLE|HR)$/
const SAFE_LINK = /^(?:https?:|mailto:)/i

/** Splits text at the places of links. */
export type ReadText = (text: string, marks: Marks, href?: string) => Inline[]

interface Reader {
  readonly text: ReadText
  readonly footnotes: ReadonlyMap<string, Element>
  /** The footnotes that already have a place in the text. */
  readonly placed: Set<string>
  /** The footnotes around the present place: one that cites itself ends there. */
  readonly inside: readonly string[]
}

/** The start and the end of a block have no space, and two spaces inside are one, as a browser shows it. */
function trimmed(inlines: Inline[]): Inline[] {
  const out: Inline[] = []
  let space = true
  for (const inline of inlines) {
    if (inline.kind !== 'text') {
      out.push(inline)
      space = inline.kind === 'break'
      continue
    }
    let text = inline.marks.code ? inline.text : inline.text.replace(/[ \t\r\n\f]+/g, ' ')
    if (space) text = text.replace(/^ /, '')
    if (!text) continue
    space = text.endsWith(' ')
    out.push({ ...inline, text })
  }
  while (out.length) {
    const last = out.at(-1)!
    if (last.kind === 'break') out.pop()
    else if (last.kind === 'text' && last.text.endsWith(' ')) {
      out.pop()
      const text = last.text.trimEnd()
      if (text) out.push({ ...last, text })
      else continue
      break
    } else break
  }
  return out
}

function inlinesOf(node: Node, reader: Reader, marks: Marks = {}, href?: string): Inline[] {
  if (node instanceof Text) return reader.text(node.data, marks, href)
  if (!(node instanceof HTMLElement)) return []
  if (node.tagName === 'BR') return [{ kind: 'break' }]
  if (node instanceof HTMLImageElement) {
    return [{ kind: 'picture', src: node.getAttribute('src') ?? '', alt: node.alt }]
  }
  if (node instanceof HTMLInputElement) return [plain(node.hasAttribute('checked') ? '☑ ' : '☐ ')]
  const footnote = node.dataset.prksFootnote
  if (footnote) {
    const body = reader.footnotes.get(footnote)
    if (!body || reader.inside.includes(footnote)) return []
    if (!reader.inside.length && reader.placed.has(footnote)) return [{ kind: 'footnoteAgain', id: footnote }]
    if (!reader.inside.length) reader.placed.add(footnote)
    const blocks = blocksOf(body, { ...reader, inside: [...reader.inside, footnote] })
    // A document has no footnote in a footnote.
    if (reader.inside.length) return [plain(' ['), ...flat(blocks), plain(']')]
    return [{ kind: 'footnote', blocks, id: footnote }]
  }
  if (node.dataset.prksFootnoteBack) return []
  if (node.classList.contains('note-math')) return reader.text(node.textContent, { ...marks, italic: true }, href)
  const own = node.tagName === 'SUP' && node.firstElementChild?.hasAttribute('data-prks-footnote') ? {} : MARKS[node.tagName]
  const link = node instanceof HTMLAnchorElement ? node.getAttribute('href') ?? '' : ''
  return Array.from(node.childNodes).flatMap((child) =>
    inlinesOf(child, reader, { ...marks, ...own }, SAFE_LINK.test(link) ? link : href))
}

/** The text of blocks in one line. */
export function flat(blocks: readonly Block[]): Inline[] {
  return blocks.flatMap((block, at): Inline[] => {
    const inlines = block.kind === 'paragraph' || block.kind === 'heading' ? [...block.inlines]
      : block.kind === 'quote' ? flat(block.blocks)
        : block.kind === 'list' ? block.items.flatMap(flat)
          : block.kind === 'code' ? [plain(block.text, { code: true })]
            : block.kind === 'table' ? block.rows.flatMap((row) => row.cells.flatMap((cell) => [...cell.inlines, plain(' ')]))
              : []
    return at && inlines.length ? [plain(' '), ...inlines] : inlines
  })
}

function tableOf(table: HTMLTableElement, reader: Reader): Block {
  const align = (cell: Element): Align => {
    const value = cell.getAttribute('align')
    return value === 'center' || value === 'right' ? value : 'left'
  }
  return {
    kind: 'table',
    rows: Array.from(table.rows, (row) => ({
      header: row.parentElement?.tagName === 'THEAD',
      cells: Array.from(row.cells, (cell): TableCell => ({ inlines: trimmed(inlinesOf(cell, reader)), align: align(cell) })),
    })).filter((row) => row.cells.length > 0),
  }
}

function blockOf(el: HTMLElement, reader: Reader): Block[] {
  switch (el.tagName) {
    case 'UL':
    case 'OL':
      return [{
        kind: 'list', ordered: el.tagName === 'OL', start: el instanceof HTMLOListElement ? el.start : 1,
        items: Array.from(el.children, (item) => blocksOf(item, reader)),
      }]
    case 'BLOCKQUOTE':
      return [{ kind: 'quote', blocks: blocksOf(el, reader) }]
    case 'PRE':
      return [{ kind: 'code', text: el.textContent.replace(/\n$/, '') }]
    case 'TABLE':
      return [tableOf(el as HTMLTableElement, reader)]
    case 'HR':
      return [{ kind: 'rule' }]
    case 'DIV':
      return blocksOf(el, reader)
    default: {
      const inlines = trimmed(inlinesOf(el, reader))
      const level = /^H([1-6])$/.exec(el.tagName)
      if (!inlines.length) return []
      return [level ? { kind: 'heading', level: Number(level[1]), inlines } : { kind: 'paragraph', inlines }]
    }
  }
}

function blocksOf(el: Element, reader: Reader): Block[] {
  const blocks: Block[] = []
  let loose: Inline[] = []
  const close = () => {
    const inlines = trimmed(loose)
    if (inlines.length) blocks.push({ kind: 'paragraph', inlines })
    loose = []
  }
  for (const node of el.childNodes) {
    if (node instanceof HTMLElement && node.classList.contains('note-footnotes')) continue
    if (node instanceof HTMLElement && BLOCKS.test(node.tagName)) {
      close()
      blocks.push(...blockOf(node, reader))
    } else {
      loose.push(...inlinesOf(node, reader))
    }
  }
  close()
  return blocks
}

/** The elements are only read: nothing in them loads, runs or reaches the page. */
function inert(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, 'text/html').body
}

/** Reads the HTML that the preview of a note shows. The HTML came through the sanitizer. */
export function readNoteHtml(html: string, text: ReadText): Block[] {
  const body = inert(html)
  const footnotes = new Map(Array.from(body.querySelectorAll('.note-footnotes > [data-prks-footnote-text]'),
    (item) => [item.getAttribute('data-prks-footnote-text')!, item] as const))
  return blocksOf(body, { text, footnotes, placed: new Set(), inside: [] })
}

/** One line of HTML that the citation formatter wrote. A numbered style puts the number and the text in two boxes. */
export function readCitationHtml(html: string): Inline[] {
  const body = inert(html)
  for (const box of body.querySelectorAll('div')) box.append(' ')
  return trimmed(inlinesOf(body, { text: (text, marks) => [plain(text, marks)], footnotes: new Map(), placed: new Set(), inside: [] }))
}
