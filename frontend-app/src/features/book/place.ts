/** Where the reader stands in a book, and what people call that place. */
import type { Book } from './package'
import { readSection, pageAt, type Section } from './section'
import { isType } from './package'

export interface BookPlace {
  readonly section: number
  readonly at: number
}

/** The reading place of a file is one number, for a book as for a PDF: the server keeps the largest section below it. */
const ROOM = 1_000_000

export const pageNumberOf = ({ section, at }: BookPlace) => section * ROOM + Math.min(at, ROOM - 1) + 1
export const placeOfPageNumber = (page: number): BookPlace => ({ section: Math.floor((page - 1) / ROOM), at: (page - 1) % ROOM })

/** The entry of the contents that the place belongs to: the last one before it. */
export function chapterAt(book: Pick<Book, 'contents'>, section: Pick<Section, 'number' | 'places'>, at: number): number {
  let found = -1
  book.contents.forEach((entry, index) => {
    const there = entry.section < section.number
      || (entry.section === section.number && (entry.id ? section.places.get(entry.id) ?? 0 : 0) <= at)
    if (there && (found < 0 || entry.section >= book.contents[found]!.section)) found = index
  })
  return found
}

/** The line of a plain text, counted from 1. */
export function lineAt({ lines }: Pick<Book, 'lines'>, { number, text }: Pick<Section, 'number' | 'text'>, at: number): number {
  let line = lines?.[number] ?? 1
  for (let end = text.indexOf('\n'); end >= 0 && end < at; end = text.indexOf('\n', end + 1)) line += 1
  return line
}

/** Letters. A printed page can hold several short sections, but never more text than this. */
const LONGEST_PAGE = 10_000

/** The printed pages of a book. A section can start in the middle of one, so the last page before it is needed too. */
export class PrintedPages {
  private readonly lastOf = new Map<number, string>()
  private readonly lengthOf = new Map<number, number>()

  constructor(private readonly book: Book) {}

  /** The page at a place of an open section. Empty when the book has no page numbers, or none before that place. */
  async at(section: Section, at: number): Promise<string> {
    return pageAt(section.pages, at) || (await this.has(section) ? this.before(section.number) : '')
  }

  private async has(section: Section): Promise<boolean> {
    if (this.book.format !== 'epub') return false
    if (this.book.pages.length || section.pages.length) return true
    // A book that marks its pages does so all through: the text near this one tells it.
    if (await this.last(section.number + 1)) return true
    for (let near = section.number - 1, passed = 0; near >= 0 && passed < LONGEST_PAGE; near -= 1) {
      if (await this.last(near)) return true
      passed += this.lengthOf.get(near) ?? 0
    }
    return false
  }

  private async before(section: number): Promise<string> {
    if (this.book.pages.length) return [...this.book.pages].reverse().find((page) => page.section < section)?.label ?? ''
    for (let number = section - 1; number >= 0; number -= 1) {
      const label = await this.last(number)
      if (label) return label
    }
    return ''
  }

  private async last(section: number): Promise<string> {
    if (!this.book.sections[section]) return ''
    let label = this.lastOf.get(section)
    if (label === undefined) {
      const read = await readSection(this.book, section).catch(() => null)
      const marks = read ? [...read.querySelectorAll('*')].filter((one) => isType(one, 'pagebreak') || one.getAttribute('role') === 'doc-pagebreak') : []
      const last = marks.at(-1)
      label = (last?.getAttribute('title') ?? last?.getAttribute('aria-label') ?? last?.textContent ?? '').trim()
      this.lastOf.set(section, label)
      this.lengthOf.set(section, read?.documentElement.textContent?.length ?? 0)
    }
    return label
  }
}
