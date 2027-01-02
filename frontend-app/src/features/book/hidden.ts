import type { Book } from './package'
import { openSection, stylesOf } from './section'
import { applyInlineStyles, bookSheet, mayHide, readerSheet } from './styles'

export interface TextRange {
  readonly start: number
  readonly end: number
}

/** The parts of the text of a section that the book hides, in order. Only the browser knows which style wins. */
export async function hiddenParts(book: Book, number: number, source: Document): Promise<TextRange[]> {
  if (!source.querySelector('[hidden]') && !mayHide(await stylesOf(book, book.sections[number]!.name, source), source)) return []
  const section = await openSection(book, number, false)
  const host = document.createElement('div')
  host.style.display = 'none'
  const root = host.attachShadow({ mode: 'open' })
  root.adoptedStyleSheets = [bookSheet(section.styles), readerSheet()]
  applyInlineStyles(section.shown)
  root.append(section.shown)
  document.body.append(host)
  try {
    const known = new Map<Element, boolean>()
    const hidden = (element: Element | null): boolean => {
      if (!element) return false
      const held = known.get(element)
      if (held !== undefined) return held
      const now = getComputedStyle(element).display === 'none' || hidden(element.parentElement)
      known.set(element, now)
      return now
    }
    return section.pieces.filter(({ shown }) => hidden(shown.parentElement)).map(({ start, end }) => ({ start, end }))
  } finally {
    host.remove()
    section.close()
  }
}
