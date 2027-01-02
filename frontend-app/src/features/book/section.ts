/**
 * One section of a book, built anew for the page.
 *
 * The text of the book is parsed into a document that runs nothing and loads
 * nothing. From it each allowed element is made again with its allowed
 * attributes, so no markup of the book reaches the page. The parsed document
 * stays: a CFI counts its elements.
 */
import { decoded, entryOf, isType, undeclared, type Book, type Target } from './package'

const HTML = 'http://www.w3.org/1999/xhtml'
const MATH = 'http://www.w3.org/1998/Math/MathML'
const SVG = 'http://www.w3.org/2000/svg'
const XLINK = 'http://www.w3.org/1999/xlink'
const MOST_TEXT = 32 * 1024 * 1024
const MOST_PICTURE = 64 * 1024 * 1024
/** So much all pictures of one section may take together. The ones after it stay places with their words. */
export const MOST_PICTURES = 256 * 1024 * 1024
/** A drawing of only these, none of them moved or cut, says nothing that its picture does not say. */
const AROUND_PICTURE = new Set(['svg', 'g', 'title', 'desc', 'metadata', 'defs', 'image'])
const CHANGES_PICTURE = ['transform', 'clip-path', 'mask', 'filter']

const TAGS = new Set(('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del dfn div dl dt em '
  + 'figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q rp rt ruby s samp section small '
  + 'span strong sub sup table tbody td tfoot th thead time tr u ul var wbr').split(' '))
const MATH_TAGS = new Set(('math maction merror mfrac mi mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mspace '
  + 'msqrt mstyle msub msubsup msup mtable mtd mtext mtr munder munderover none').split(' '))
/** Parts of a formula that browsers do not know. What they hold is shown in a row. */
const MATH_ROWS = new Set('menclose mfenced mlabeledtr mlongdiv mstack msgroup msrow mscarries mscarry'.split(' '))
const MATH_ATTRIBUTES = ['mathvariant', 'display', 'stretchy', 'fence', 'separator', 'accent', 'accentunder', 'linethickness', 'columnspan', 'rowspan', 'open', 'close']
/** Neither shown nor read as text. The server leaves out the same. */
const HIDDEN = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe', 'object'])
const ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  // The styles of the book name its elements also by id.
  '*': ['id', 'class', 'lang', 'dir', 'title', 'hidden'], ol: ['start', 'reversed', 'type'], li: ['value'], img: ['alt'],
  td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'], col: ['span'], colgroup: ['span'],
}
const BLOCKS = new Set(('address article aside blockquote dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main '
  + 'nav ol p pre section table td th tr ul').split(' '))
const ROLES: readonly (readonly [string, string])[] = [
  ['noteref', 'doc-noteref'], ['footnote', 'doc-footnote'], ['endnote', 'doc-endnote'],
]
const NOTES = ['footnote', 'endnote', 'footnotes', 'endnotes', 'rearnote', 'rearnotes']
/** The server has the same number. A longer text is no page number: old HTML does not end `<span/>`. */
const LONGEST_MARK = 40
/** A side of a picture as HTML writes it: pixels of the page, or a part of the line. */
const SIDE = /^\s*(\d+(?:\.\d+)?)(%|px)?\s*$/
const PICTURES = /^image\/(jpeg|png|gif|webp|avif|svg\+xml)$/

export interface TextPiece {
  readonly source: Text
  readonly shown: Text
  readonly start: number
  readonly end: number
  /** The paragraph or other block that the text stands in. */
  readonly block: Element
  /** A line break of the book stands before the text. */
  readonly afterBreak: boolean
}

/** A bracket or a comma of a formula that is on the page, but not in the text of the book. */
interface Sign {
  readonly text: string
  readonly shown: Node
  readonly block: Element
  /** A bracket is a part of the words that hold all of this text, and a comma of those on both sides of it. */
  readonly from: number
  to: number
  /** The piece that comes after it. */
  readonly next: number
}

export interface SectionPage {
  readonly label: string
  readonly at: number
}

export interface Section {
  readonly number: number
  readonly source: Document
  readonly shown: HTMLElement
  readonly pieces: readonly TextPiece[]
  readonly signs: readonly Sign[]
  readonly text: string
  /** Printed pages that start in this section, in order. */
  readonly pages: readonly SectionPage[]
  /** Where the element with this id stands in the text. */
  readonly places: ReadonlyMap<string, number>
  /** What stands on the page for a text that the page does not show, such as the drawing of a formula. */
  readonly drawings: ReadonlyMap<Text, Element>
  readonly links: WeakMap<Element, Target>
  /** The style sheets that the section names, as text. */
  readonly styles: readonly string[]
  /** Lets go of the pictures. */
  readonly close: () => void
}

/** The size that the book gives a picture, as a formula in a line has one. It grows with the letters; `styles.ts` applies it. */
function keepSize(from: Element, image: HTMLElement): void {
  for (const name of ['width', 'height'] as const) {
    const [, size, unit] = SIDE.exec(from.getAttribute(name) ?? '') ?? []
    if (!Number(size) || (unit === '%' && name === 'height')) continue
    image.dataset.side = name
    image.style.setProperty('--own-side', unit === '%' ? `${size}%` : `${Number((Number(size) / 16).toFixed(4))}em`)
    return
  }
}

/** What one parsed section says, before anything is built for the page. */
export async function readSection(book: Book, number: number): Promise<Document> {
  if (book.read) return book.read(number)
  const text = undeclared(await book.zip.bytes(book.sections[number]!.name, MOST_TEXT))
  const read = new DOMParser().parseFromString(text, 'application/xhtml+xml')
  // Old books hold HTML that is no XML.
  return read.querySelector('parsererror') ? new DOMParser().parseFromString(text, 'text/html') : read
}

/** The text of a section and the places of its names as `openSection` counts them, without the page around it. */
export function sectionText(source: Document): Pick<Section, 'text' | 'places' | 'pages'> & { readonly breaks: readonly number[] } {
  const parts: string[] = []
  const places = new Map<string, number>()
  const pages: SectionPage[] = []
  /** Where a paragraph, another block or a line starts or ends. */
  const breaks: number[] = []
  let at = 0
  const walk = (from: Node): void => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        parts.push((node as Text).data)
        at += (node as Text).data.length
      }
      else if (node instanceof Element && !HIDDEN.has(tagOf(node)) && node.namespaceURI !== SVG && !NOT_COUNTED.has(node)) {
        if (node.id && !places.has(node.id)) places.set(node.id, at)
        if (isPageMark(node)) {
          const label = pageOfMark(node)
          if (label) pages.push({ label, at })
          namesIn(node, places, at)
          continue
        }
        const breaking = tagOf(node) === 'br' || BLOCKS.has(tagOf(node))
        if (breaking) breaks.push(at)
        walk(node.namespaceURI === MATH && !MATH_TAGS.has(tagOf(node)) ? inMath(node) : node)
        if (breaking) breaks.push(at)
      }
    }
  }
  walk(contentOf(bodyOf(source)))
  return { text: parts.join(''), places, pages, breaks }
}

const bodyOf = (source: Document) => source.getElementsByTagNameNS(HTML, 'body')[0] ?? source.documentElement
/** What a section shows: the elements of its body, or the drawing that is the whole section. */
const contentOf = (body: Element): Node => (body.namespaceURI === SVG ? only(body) : body)
/** Of a formula with several forms the first one is shown; another unknown element says nothing. */
function inMath(element: Element): Node {
  if (MATH_ROWS.has(tagOf(element))) return element
  return tagOf(element) === 'semantics' && element.firstElementChild ? only(element.firstElementChild) : only()
}

const tagOf = (element: Element) => element.localName.toLowerCase()
/** Where a printed page starts. Its number is no word of the text. */
const isPageMark = (element: Element) => (isType(element, 'pagebreak') || element.getAttribute('role') === 'doc-pagebreak')
  && (element.textContent ?? '').trim().length <= LONGEST_MARK
const pageOfMark = (mark: Element) => (mark.getAttribute('title') ?? mark.getAttribute('aria-label') ?? mark.textContent ?? '').trim()

function namesIn(mark: Element, places: Map<string, number>, at: number): void {
  for (const { id } of mark.querySelectorAll('[id]')) if (!places.has(id)) places.set(id, at)
}

/** `pictures`: whether to read them too. */
export async function openSection(book: Book, number: number, pictures = true): Promise<Section> {
  const source = await readSection(book, number)
  const { name } = book.sections[number]!
  const pieces: TextPiece[] = []
  const signs: Sign[] = []
  const pages: SectionPage[] = []
  const places = new Map<string, number>()
  const links = new WeakMap<Element, Target>()
  const drawings = new Map<Text, Element>()
  const urls: Promise<string>[] = []
  const shared = new Map<string, Promise<string>>()
  let room = MOST_PICTURES
  let before: Promise<unknown> = Promise.resolve()
  let at = 0
  let broken = false
  let counted = true
  let closed = false

  /** One picture after the other, so that only one of them is in memory twice. */
  function read(entry: string): Promise<BlobPart> {
    const size = book.zip.sizeOf(entry)
    if (size > room) return Promise.reject(new Error('The pictures of the section are too large.'))
    room -= size
    const bytes = before.then(() => {
      if (closed) throw new Error('The section is closed.')
      return book.zip.bytes(entry, MOST_PICTURE)
    })
    before = bytes.catch(() => {})
    return bytes
  }
  function addressFor(bytes: Promise<BlobPart>, type: string): Promise<string> {
    const url = bytes.then((data) => URL.createObjectURL(new Blob([data], { type })))
    urls.push(url)
    return url
  }
  function picture(image: HTMLImageElement, url: Promise<string>): void {
    url.then((made) => { if (!closed) image.src = made }, () => image.classList.add('missing'))
  }
  function pictureFile(address: string | null): { name: string; type: string } | null {
    const entry = address && pictures ? entryOf(name, address) : null
    const type = entry ? book.mediaType(entry.name) || guessed(entry.name) : ''
    return entry && PICTURES.test(type) ? { name: entry.name, type } : null
  }
  function pictureOf(address: string | null, alt: string): HTMLElement {
    const image = document.createElement('img')
    image.alt = alt
    const file = pictureFile(address)
    if (file) {
      const url = shared.get(file.name) ?? addressFor(read(file.name), file.type)
      shared.set(file.name, url)
      picture(image, url)
    } else image.classList.add('missing')
    return image
  }
  /** The text of a drawing with its pictures in it, as a picture loads no other file. */
  async function whole(svg: Element): Promise<string> {
    const made = svg.cloneNode(true) as Element
    for (const one of made.getElementsByTagNameNS(SVG, 'image')) {
      const file = pictureFile(addressOf(one))
      const data = file && await read(file.name).then((bytes) => dataAddress(new Blob([bytes], { type: file.type }))).catch(() => null)
      one.removeAttributeNS(XLINK, 'href')
      if (data) one.setAttribute('href', data)
      else one.removeAttribute('href')
    }
    return new XMLSerializer().serializeToString(made)
  }
  /** A drawing becomes a picture: in a picture no script runs and nothing loads. */
  function drawing(svg: Element): HTMLElement {
    const inner = [...svg.getElementsByTagNameNS(SVG, 'image')]
    const alt = svg.getAttribute('aria-label') ?? svg.getElementsByTagNameNS(SVG, 'title')[0]?.textContent ?? ''
    if (inner.length === 1 && onlyAround(svg)) return pictureOf(addressOf(inner[0]!), alt)
    const image = document.createElement('img')
    image.alt = alt
    if (pictures) picture(image, addressFor(whole(svg), 'image/svg+xml'))
    return image
  }
  function link(from: Element, to: HTMLAnchorElement): void {
    const href = (from.getAttribute('href') ?? '').trim()
    if (/^(https?|mailto):/i.test(href)) {
      to.href = href
      to.target = '_blank'
      to.rel = 'noopener noreferrer'
      return
    }
    const entry = href ? entryOf(name, href) : null
    const section = entry ? book.sections.findIndex((one) => one.name === entry.name) : -1
    if (section < 0) return
    to.href = '#'
    links.set(to, { section, id: entry!.id })
  }

  function build(from: Node, to: Element, block: Element): void {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        const text = node as Text
        if (!text.data) continue
        const shown = document.createTextNode(text.data)
        to.append(shown)
        if (!counted) continue
        pieces.push({ source: text, shown, start: at, end: at += text.data.length, block, afterBreak: broken })
        broken = false
      } else if (node instanceof Element) element(node, to, block)
    }
  }
  /** Its brackets and commas stand in attributes, so they are no text of the book. */
  function fenced(from: Element, row: Element, block: Element): void {
    const start = at
    const sign = (text: string, from = at) => {
      if (!text) return null
      const shown = document.createTextNode(text)
      const made = document.createElementNS(MATH, 'mo')
      made.append(shown)
      row.append(made)
      const one: Sign = { text, shown, block, from, to: at, next: pieces.length }
      signs.push(one)
      return one
    }
    const between = [...(from.getAttribute('separators') ?? ',').replace(/\s/g, '')]
    const open = sign(from.getAttribute('open') ?? '(')
    let count = 0
    for (const node of from.childNodes) {
      if (node instanceof Element && count++) sign(between[Math.min(count - 1, between.length) - 1] ?? '')
      build(only(node), row, block)
    }
    sign(from.getAttribute('close') ?? ')', start)
    if (open) open.to = at
  }
  function element(from: Element, to: Element, block: Element): void {
    const tag = tagOf(from)
    if (HIDDEN.has(tag)) return
    const id = from.id || from.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'id')
    if (id && !places.has(id)) places.set(id, at)
    if (isPageMark(from)) {
      const label = pageOfMark(from)
      if (label) pages.push({ label, at })
      return namesIn(from, places, at)
    }
    if (from.namespaceURI === SVG) {
      if (tag === 'svg') to.append(drawing(from))
      return
    }
    if (NOT_COUNTED.has(from) && counted) {
      to.lastElementChild?.setAttribute('aria-hidden', 'true')
      counted = false
      const text = pieces.at(-1)?.shown
      element(from, to, block)
      if (text && text.parentElement === to.lastElementChild?.previousElementSibling) drawings.set(text, to.lastElementChild!)
      counted = true
      return
    }
    if (from.namespaceURI === MATH) {
      if (MATH_TAGS.has(tag)) {
        const made = document.createElementNS(MATH, tag)
        copy(from, made, MATH_ATTRIBUTES)
        to.append(made)
        build(from, made, block)
      } else if (MATH_ROWS.has(tag)) {
        const row = document.createElementNS(MATH, tag === 'mlabeledtr' ? 'mtr' : 'mrow')
        to.append(row)
        if (tag === 'mfenced') fenced(from, row, block)
        else build(from, row, block)
      } else build(inMath(from), to, block)
      return
    }
    if (!TAGS.has(tag)) return build(from, to, block)
    const inline = from.getAttribute('style')
    if (tag === 'img') {
      const image = pictureOf(from.getAttribute('src'), from.getAttribute('alt') ?? '')
      copy(from, image, ATTRIBUTES['*']!)
      keepSize(from, image)
      if (inline) inlineStyles.push([image, inline])
      to.append(image)
      return
    }
    const made = document.createElement(tag)
    copy(from, made, [...ATTRIBUTES['*']!, ...(ATTRIBUTES[tag] ?? [])])
    if (inline) inlineStyles.push([made, inline])
    const role = ROLES.find(([type]) => isType(from, type))?.[1]
    if (role) made.setAttribute('role', role)
    // A book hides its notes for readers that open them in a box of their own. Here the number leads to the note.
    if (NOTES.some((type) => isType(from, type))) {
      made.removeAttribute('hidden')
      made.dataset.note = ''
    }
    if (made instanceof HTMLAnchorElement) link(from, made)
    to.append(made)
    if (tag === 'br') broken = true
    build(from, made, BLOCKS.has(tag) ? made : block)
  }

  const inlineStyles: [HTMLElement, string][] = []
  const shown = document.createElement('div')
  shown.className = `section ${book.format}`
  if (book.lines) shown.style.setProperty('counter-reset', `line ${book.lines[number]! - 1}`)
  const body = bodyOf(source)
  const root = source.documentElement
  shown.lang = body.getAttribute('lang') || root.getAttribute('lang') || root.getAttribute('xml:lang') || book.language
  const direction = body.getAttribute('dir') || root.getAttribute('dir')
  if (direction) shown.dir = direction
  // The styles of a book name its body and the classes of it. In the shadow tree a second body is a plain block.
  const inner = document.createElement('body')
  copy(body, inner, ['id', 'class'])
  const inline = body.getAttribute('style')
  if (inline) inlineStyles.push([inner, inline])
  shown.append(inner)
  build(contentOf(body), inner, inner)
  for (const [made, style] of inlineStyles) INLINE.set(made, style)

  const listed = book.pages.flatMap((page) => {
    if (page.section !== number) return []
    const place = page.id ? places.get(page.id) : 0
    return place === undefined ? [] : [{ label: page.label, at: place }]
  })
  return {
    number, source, shown, pieces, signs, places, links, drawings,
    text: pieces.map(({ source: { data } }) => data).join(''),
    pages: (listed.length ? listed : pages).sort((one, two) => one.at - two.at),
    styles: await stylesOf(book, name, source),
    close() {
      closed = true
      for (const url of urls) url.then((made) => URL.revokeObjectURL(made), () => {})
    },
  }
}

/** Elements that are shown and are no text of the section: the text beside them says the same. */
export const NOT_COUNTED = new WeakSet<Element>()

/** The `style` attribute that an element of the book had. `styles.ts` takes the harmless part of it. */
export const INLINE = new WeakMap<HTMLElement, string>()

const addressOf = (image: Element) => image.getAttributeNS(XLINK, 'href') ?? image.getAttribute('href')
const onlyAround = (svg: Element) => [svg, ...svg.querySelectorAll('*')].every((one) => one.namespaceURI !== SVG
  || (AROUND_PICTURE.has(tagOf(one)) && !CHANGES_PICTURE.some((name) => one.hasAttribute(name))))
const dataAddress = (data: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => { resolve(reader.result as string) }
  reader.onerror = () => { reject(reader.error ?? new Error('The picture could not be read.')) }
  reader.readAsDataURL(data)
})

const only = (...elements: Node[]) => ({ childNodes: elements as unknown as NodeListOf<ChildNode> }) as Node

function copy(from: Element, to: Element, names: readonly string[]): void {
  for (const name of names) {
    const value = from.getAttribute(name) ?? (name === 'lang' ? from.getAttribute('xml:lang') : null)
    if (value !== null) to.setAttribute(name, value)
  }
}

function guessed(name: string): string {
  const ending = /\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? ''
  return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ending] ?? ''
}

/** A book needs few, and sheets that load each other twice would grow without an end. */
const MOST_SHEETS = 64
const IMPORT = /(?:@charset[^;]*;|@layer[^;{]*;|@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s"');]+))\s*\)?([^;]*);)/iy

/** The sheets that the sheet `text` of the entry `name` loads from the book, each before the one that loads it. */
async function withImports(book: Book, name: string, text: string, found: string[], above: readonly string[] = []): Promise<void> {
  let at = 0
  while (at < text.length) {
    if (/\s/.test(text[at]!)) {
      at += 1
      continue
    }
    if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2)
      at = end < 0 ? text.length : end + 2
      continue
    }
    IMPORT.lastIndex = at
    const rule = IMPORT.exec(text)
    if (!rule) break
    at += rule[0].length
    const href = rule[1] ?? rule[2] ?? rule[3]
    const entry = href && /^\s*(all|screen)?\s*$/i.test(rule[4]!) ? entryOf(name, href) : null
    if (entry && !above.includes(entry.name)) await addSheet(book, entry.name, found, above)
  }
  found.push(text)
}

async function addSheet(book: Book, name: string, found: string[], above: readonly string[] = []): Promise<void> {
  if (found.length + above.length >= MOST_SHEETS) return
  // A style sheet that is not there changes only the look.
  const text = await book.zip.bytes(name, MOST_TEXT).then(decoded, () => '')
  if (text) await withImports(book, name, text, found, [...above, name])
}

export async function stylesOf(book: Book, name: string, source: Document): Promise<string[]> {
  const found: string[] = []
  for (const one of source.querySelectorAll('link[rel~="stylesheet"][href], style')) {
    if (tagOf(one) === 'style') {
      await withImports(book, name, one.textContent ?? '', found)
      continue
    }
    const entry = entryOf(name, one.getAttribute('href')!)
    if (entry) await addSheet(book, entry.name, found)
  }
  return found
}

// -- text and places --------------------------------------------------------------------------

/** The piece that holds the character `at`; the last one for the end of the text. */
export function pieceAt(section: Pick<Section, 'pieces'>, at: number): TextPiece | null {
  const { pieces } = section
  let low = 0
  let high = pieces.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (pieces[middle]!.end > at) high = middle
    else low = middle + 1
  }
  return pieces[low] ?? null
}

/** Whether the styles of the book hide the piece. A section that is not on the page yet hides nothing. */
export function isHidden({ shown }: { readonly shown: Node }): boolean {
  for (let element = shown.parentElement; element; element = element.parentElement) if (getComputedStyle(element).display === 'none') return true
  return false
}

/** The text as a person reads it: without what the book hides, one space between words, and an empty line between paragraphs. */
export function readable({ pieces, signs, text }: Pick<Section, 'pieces' | 'signs' | 'text'>, start: number, end: number): string {
  const parts: string[] = []
  let block: Element | null = null
  const words = (from: number, to: number) => text.slice(from, to).trim() !== ''
  const within = signs.filter((sign) => (sign.from < sign.to
    ? start < sign.to && end > sign.from && !words(sign.from, start) && !words(end, sign.to)
    : start < sign.to && end > sign.to && words(start, sign.to) && words(sign.to, end)) && !isHidden(sign))
  let given = 0
  const give = (next: number, of: Element | null) => {
    for (; within[given] && within[given]!.next <= next && (!of || within[given]!.block === of); given += 1) parts.push(within[given]!.text)
  }
  for (const [index, piece] of pieces.entries()) {
    if (piece.end <= start || piece.start >= end) continue
    const words = text.slice(Math.max(start, piece.start), Math.min(end, piece.end))
    if ((!words.trim() && piece.block !== block) || isHidden(piece)) continue
    if (block) give(index, block)
    if (block && piece.block !== block) parts.push('\n\n')
    else if (piece.afterBreak) parts.push(' ')
    block = piece.block
    give(index, null)
    parts.push(words.replace(/\s+/g, ' '))
  }
  give(pieces.length, null)
  return parts.join('').replace(/ *\n\n */g, '\n\n').replace(/ {2,}/g, ' ').trim()
}

/** The printed page at a place in the section; empty when none started in it before. */
export function pageAt(pages: readonly SectionPage[], at: number): string {
  return [...pages].reverse().find((page) => page.at <= at)?.label ?? ''
}

/** Moves the ends of a marked text off the spaces beside it. Null when only spaces are marked. */
export function trimmed(text: string, start: number, end: number): { start: number; end: number } | null {
  while (start < end && !text[start]!.trim()) start += 1
  while (end > start && !text[end - 1]!.trim()) end -= 1
  return start < end ? { start, end } : null
}
