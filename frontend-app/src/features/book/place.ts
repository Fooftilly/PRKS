/** Where the reader stands in a book, and what people call that place. */
import type { Book, Target } from './package'
import { pageAt, readSection, sectionText, type Section, type SectionPage } from './section'

export interface BookPlace {
  readonly section: number
  readonly at: number
}

/** How much of the book stands before each section, and all of it. A section never has more letters than bytes. */
export const startsOf = ({ sections, zip }: Pick<Book, 'sections'> & { readonly zip: Pick<Book['zip'], 'sizeOf'> }): number[] => {
  let sum = 0
  return [0, ...sections.map(({ name }) => sum += zip.sizeOf(name) + 1)]
}

/** The reading place of a file is one number, for a book as for a PDF: the letters and bytes up to it. */
export const pageNumberOf = (starts: readonly number[], { section, at }: BookPlace) => Math.min(starts[section]! + at, starts[section + 1]! - 1) + 1
export function placeOfPageNumber(starts: readonly number[], page: number): BookPlace {
  const after = starts.findIndex((start) => start >= page)
  const section = (after < 0 ? starts.length : Math.max(1, after)) - 1
  return { section, at: page - 1 - starts[section]! }
}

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
  private readonly marksOf = new Map<number, readonly SectionPage[]>()
  private readonly lengthOf = new Map<number, number>()

  constructor(private readonly book: Book) {}

  /** The page at a place of an open section. Empty when the book has no page numbers, or none before that place. */
  async at(section: Section, at: number): Promise<string> {
    return pageAt(section.pages, at) || (await this.has(section) ? this.before(section.number) : '')
  }

  /** Where the printed page with this name starts. */
  async find(name: string): Promise<BookPlace | Target | null> {
    const wanted = name.trim().toLowerCase()
    const called = ({ label }: { readonly label: string }) => label.toLowerCase() === wanted
    if (this.book.pages.length) return this.book.pages.find(called) ?? null
    for (let section = 0; section < this.book.sections.length; section += 1) {
      const mark = (await this.marks(section)).find(called)
      if (mark) return { section, at: mark.at }
    }
    return null
  }

  async has(section: Section): Promise<boolean> {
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

  private readonly last = async (section: number) => (await this.marks(section)).at(-1)?.label ?? ''

  private async marks(section: number): Promise<readonly SectionPage[]> {
    if (!this.book.sections[section]) return []
    let marks = this.marksOf.get(section)
    if (!marks) {
      const read = await readSection(this.book, section).then(sectionText, () => null)
      marks = read?.pages ?? []
      this.marksOf.set(section, marks)
      this.lengthOf.set(section, read?.text.length ?? 0)
    }
    return marks
  }
}
