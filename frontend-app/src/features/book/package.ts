/** What an EPUB says of itself: its sections in order, its contents and its printed pages. */
import { BookProblem, Zip } from './zip'

export const OPS = 'http://www.idpf.org/2007/ops'
const MOST_XML = 16 * 1024 * 1024
const MOST_SECTIONS = 2000
const PACKAGE_TYPE = 'application/oebps-package+xml'
/** Fonts alone are scrambled, as the EPUB standard allows: the text is free. PRKS shows its own fonts. */
const FONTS_ONLY = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'])

/** A place that the book names: a section by its number, and an element in it. */
export interface Target {
  readonly section: number
  readonly id: string
}

export interface ContentsEntry extends Target {
  readonly label: string
  readonly level: number
}

export interface PrintedPage extends Target {
  readonly label: string
}

export interface BookSection {
  readonly name: string
  /** The number of the `itemref` among the children of the spine, for a CFI. */
  readonly step: number
}

export interface Book {
  readonly zip: Pick<Zip, 'bytes' | 'sizeOf'>
  readonly format: 'epub' | 'md' | 'txt'
  /** Gives the parsed text of a section that does not stand in the archive. */
  readonly read?: (number: number) => Document | Promise<Document>
  /** The whole text of a file that is no e-book. */
  readonly text?: string
  /** Of a plain text: the number of the first line of each section. */
  readonly lines?: readonly number[]
  readonly language: string
  /** The number of the spine among the children of the package, for a CFI. */
  readonly spineStep: number
  readonly sections: readonly BookSection[]
  readonly contents: readonly ContentsEntry[]
  readonly pages: readonly PrintedPage[]
  /** Its pages are laid out one by one, as in a picture book. */
  readonly fixed: boolean
  mediaType: (name: string) => string
}

export function decoded(bytes: Uint8Array): string {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes)
  }
  const named = /^\uFEFF?<\?xml[^>]*encoding=["']([\w.:-]{1,40})["']/.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 200)).replace('ï»¿', ''))?.[1]
  try {
    return new TextDecoder(named ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** The text of a file of the book, which may name its document type but declare nothing of its own (`docs/secure-coding.md`). */
export function undeclared(bytes: Uint8Array): string {
  const text = decoded(bytes)
  if (/<!\s*(?:ENTITY|DOCTYPE[^>[]*\[)/i.test(text)) throw new BookProblem('damaged')
  return text
}

async function xml(zip: Zip, name: string): Promise<Document> {
  const text = undeclared(await zip.bytes(name, MOST_XML))
  const read = new DOMParser().parseFromString(text, 'application/xml')
  if (read.querySelector('parsererror')) throw new BookProblem('damaged')
  return read
}

/** The entry that `href` in the entry `base` names. Empty for an address outside of the book. */
export function entryOf(base: string, href: string): { name: string; id: string } | null {
  if (/^\s*([a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null
  const [path = '', id = ''] = href.trim().split('#', 2)
  const parts: string[] = path ? base.split('/').slice(0, -1) : base.split('/')
  for (const part of unescaped(path.split('?', 1)[0]!).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return { name: parts.join('/'), id: unescaped(id) }
}

function unescaped(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const all = (root: Document | Element, name: string) => [...root.getElementsByTagNameNS('*', name)]
const words = (element: Element | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim()
/** Where an element stands among its siblings, as a CFI counts. */
export const stepOf = (element: Element) => [...element.parentElement!.children].indexOf(element) * 2 + 2

async function refuseProtected(zip: Zip): Promise<void> {
  if (zip.has('META-INF/sinf.xml')) throw new BookProblem('protected')
  if (!zip.has('META-INF/encryption.xml')) return
  for (const data of all(await xml(zip, 'META-INF/encryption.xml'), 'EncryptedData')) {
    const methods = [...data.children].filter((one) => one.localName === 'EncryptionMethod').map((one) => one.getAttribute('Algorithm') ?? '')
    if (!methods.length || methods.some((method) => !FONTS_ONLY.has(method))) throw new BookProblem('protected')
  }
}

export async function openBook(file: Blob): Promise<Book> {
  const zip = await Zip.open(file)
  await refuseProtected(zip)
  const roots = all(await xml(zip, 'META-INF/container.xml'), 'rootfile')
  const base = (roots.find((one) => one.getAttribute('media-type') === PACKAGE_TYPE) ?? roots[0])?.getAttribute('full-path')
  if (!base) throw new BookProblem('damaged')
  const root = await xml(zip, base)

  const items = new Map<string, { name: string; type: string; properties: string[] }>()
  const types = new Map<string, string>()
  for (const item of all(root, 'item')) {
    const name = entryOf(base, item.getAttribute('href') ?? '')?.name
    if (!name) continue
    const type = item.getAttribute('media-type') ?? ''
    items.set(item.getAttribute('id') ?? '', { name, type, properties: (item.getAttribute('properties') ?? '').split(/\s+/) })
    types.set(name, type)
  }
  const spine = all(root, 'spine')[0]
  const sections = all(root, 'itemref').flatMap((one) => {
    const item = items.get(one.getAttribute('idref') ?? '')
    return item ? [{ name: item.name, step: stepOf(one) }] : []
  })
  if (!spine || !sections.length || sections.length > MOST_SECTIONS) throw new BookProblem('damaged')

  const book = {
    zip, sections, format: 'epub' as const,
    language: words(all(root, 'language')[0]),
    spineStep: stepOf(spine),
    fixed: all(root, 'meta').some((one) => one.getAttribute('property') === 'rendition:layout' && words(one) === 'pre-paginated'),
    mediaType: (name: string) => types.get(name) ?? '',
  }
  const nav = [...items.values()].find(({ properties }) => properties.includes('nav'))
  const ncx = items.get(spine.getAttribute('toc') ?? '') ?? [...items.values()].find(({ type }) => type === 'application/x-dtbncx+xml')
  // A book without a readable list of contents still opens: it has its sections.
  const lists = await (nav ? navigation(zip, nav.name, sections) : ncx ? oldNavigation(zip, ncx.name, sections) : none()).catch(none)
  return { ...book, ...lists }
}

type Lists = Pick<Book, 'contents' | 'pages'>
const none = async (): Promise<Lists> => ({ contents: [], pages: [] })

function targetIn(sections: readonly BookSection[], base: string, href: string | null | undefined): Target | null {
  const entry = href ? entryOf(base, href) : null
  const section = entry ? sections.findIndex(({ name }) => name === entry.name) : -1
  return section < 0 ? null : { section, id: entry!.id }
}

export function isType(element: Element, type: string): boolean {
  return (element.getAttributeNS(OPS, 'type') ?? element.getAttribute('epub:type') ?? '').split(/\s+/).includes(type)
}

async function navigation(zip: Zip, name: string, sections: readonly BookSection[]): Promise<Lists> {
  const lists = all(await xml(zip, name), 'nav')
  const contents: ContentsEntry[] = []
  const read = (list: Element | undefined, level: number): void => {
    for (const row of list?.children ?? []) {
      const link = [...row.children].find((one) => one.localName === 'a' || one.localName === 'span')
      const inner = [...row.children].find((one) => one.localName === 'ol')
      // A heading without an address leads where its first entry does.
      const target = targetIn(sections, name, link?.getAttribute('href')) ?? targetIn(sections, name, inner?.querySelector('a')?.getAttribute('href'))
      if (target && words(link)) contents.push({ ...target, label: words(link), level })
      read(inner, level + 1)
    }
  }
  const named = (type: string) => lists.find((one) => isType(one, type))
  read(all(named('toc') ?? lists[0]!, 'ol')[0], 1)
  const listed = named('page-list')
  const pages = (listed ? all(listed, 'a') : []).flatMap((link) => {
    const target = targetIn(sections, name, link.getAttribute('href'))
    return target && words(link) ? [{ ...target, label: words(link) }] : []
  })
  return { contents, pages }
}

async function oldNavigation(zip: Zip, name: string, sections: readonly BookSection[]): Promise<Lists> {
  const root = await xml(zip, name)
  const child = (element: Element, tag: string) => [...element.children].find((one) => one.localName === tag)
  const entry = (point: Element) => {
    const target = targetIn(sections, name, child(point, 'content')?.getAttribute('src'))
    const label = words(child(point, 'navLabel'))
    return target && label ? { ...target, label } : null
  }
  const contents: ContentsEntry[] = []
  const read = (parent: Element | undefined, level: number): void => {
    for (const point of parent?.children ?? []) {
      if (point.localName !== 'navPoint') continue
      const found = entry(point)
      if (found) contents.push({ ...found, level })
      read(point, level + 1)
    }
  }
  read(all(root, 'navMap')[0], 1)
  return { contents, pages: all(root, 'pageTarget').flatMap((point) => entry(point) ?? []) }
}
