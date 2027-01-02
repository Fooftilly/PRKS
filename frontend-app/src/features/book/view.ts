/** The page that shows one section of a book: its layout, the place in it and the marks on it. */
import { paint, paintSheet, type Painted } from './painting'
import { pieceAt, type Section } from './section'
import { applyInlineStyles, bookSheet, readerSheet } from './styles'

const GAP = 48
const SIDE = 24
const STEP = 60
/** The part of the old screen that stays in view, so the reader finds the line again. */
const KEPT = 0.1

export interface MarkOnText {
  readonly name: string
  readonly start: number
  readonly end: number
}

export type Move = 'forward' | 'back' | 'up' | 'down'

export class BookView {
  readonly root: ShadowRoot
  readonly scroller: HTMLElement
  private readonly book: HTMLElement
  private section: Section | null = null
  private pages = false
  /** The character that stays in view while the layout changes. */
  private anchor = 0
  /** The last screen stays in view instead: a section can end with a picture or with spaces. */
  private atEnd = false
  /** How far under the top of the screen it stands. */
  private under = 0
  /** Where the scroller last stood, and the sizes that the watcher sees. */
  private stood = { left: 0, top: 0, sizes: '' }
  private readonly watcher: ResizeObserver

  constructor(private readonly host: HTMLElement, private readonly moved: () => void) {
    this.root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    this.scroller = document.createElement('div')
    this.scroller.className = 'scroller'
    this.scroller.tabIndex = 0
    this.scroller.setAttribute('role', 'document')
    this.book = document.createElement('div')
    this.book.className = 'book'
    // What the page itself puts at the end of the text.
    this.scroller.append(this.book, document.createElement('slot'))
    this.root.replaceChildren(this.scroller)
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true })
    this.watcher = new ResizeObserver(() => this.layout())
    this.watcher.observe(host)
    this.watcher.observe(this.book)
    // On pages of a fixed size a picture that arrives moves the words, and no box changes its size.
    for (const event of ['load', 'error']) this.book.addEventListener(event, this.onPicture, true)
  }

  private readonly onPicture = () => {
    if (this.pages) this.put()
  }

  /** The event of a move comes later. The view itself moves the text, and the browser does when a size changes: both say nothing about the reader. */
  private readonly onScroll = () => {
    const { left, top, sizes } = this.stood
    const now = this.standing()
    // After a new size the watcher puts the words back.
    if (now.sizes !== sizes) return
    if (now.left === left && now.top === top) return
    this.stood = now
    this.anchor = this.placeNow()
    this.under = 0
    this.atEnd = false
    this.moved()
  }

  show(section: Section, at: number): void {
    this.section = section
    paint(this, [])
    this.root.adoptedStyleSheets = [bookSheet(section.styles), readerSheet(), paintSheet()]
    applyInlineStyles(section.shown)
    this.book.replaceChildren(section.shown)
    this.go(at)
  }

  clear(): void {
    this.section = null
    paint(this, [])
    this.book.replaceChildren()
  }

  flow(pages: boolean): void {
    this.pages = pages
    this.host.toggleAttribute('data-pages', pages)
    this.layout()
  }

  /** Puts the same words back in view after the size of the pane, of the letters or of a picture changed. */
  layout(): void {
    if (this.pages) {
      const letter = Number.parseFloat(getComputedStyle(this.book).fontSize) || 16
      const most = Number.parseFloat(this.host.style.getPropertyValue('--book-width')) * letter
      const width = Math.floor(Math.max(120, Math.min(most || Infinity, this.host.clientWidth - 2 * SIDE)))
      this.host.style.setProperty('--page-width', `${width}px`)
      this.host.style.setProperty('--page-gap', `${GAP}px`)
      this.host.style.setProperty('--page-height', `${this.scroller.clientHeight}px`)
    }
    this.put()
  }

  /** Shows the words at a character of the section. */
  go(at: number): void {
    this.anchor = at
    this.under = STEP
    this.atEnd = false
    this.put()
  }

  goToEnd(): void {
    this.anchor = Math.max(0, (this.section?.text.trimEnd().length ?? 0) - 1)
    this.under = STEP
    this.atEnd = true
    this.put()
  }

  /** The box of the letter at a place, or of the last one before it. The space between two blocks and what the book hides have no box. */
  private boxAt(at: number): DOMRect | null {
    const { pieces = [], text = '' } = this.section ?? {}
    const box = (letter: number) => {
      const seen = this.rangeOf(letter, letter + 1)?.getBoundingClientRect()
      return seen && (seen.width || seen.height) ? seen : null
    }
    const letter = /\S/g
    letter.lastIndex = at
    const next = letter.exec(text)
    const found = next && box(next.index)
    if (found) return found
    for (const { start, end } of [...pieces].reverse()) {
      const last = start < at ? start + text.slice(start, Math.min(end, at)).trimEnd().length - 1 : -1
      const before = last >= start ? box(last) : null
      if (before) return before
    }
    return null
  }

  private put(): void {
    const { scroller, anchor: at } = this
    const box = at > 0 && !this.atEnd ? this.boxAt(at) : null
    if (this.atEnd) this.scrollTo(this.pages ? (this.pageNow().count - 1) * this.turn : 0, this.pages ? 0 : scroller.scrollHeight)
    else if (this.pages) this.scrollTo(box ? this.pageOf(box.left) * this.turn : 0, 0)
    else {
      const top = box ? scroller.scrollTop + box.top - scroller.getBoundingClientRect().top - this.under : 0
      this.scrollTo(0, Math.max(0, top))
    }
    this.moved()
  }

  private scrollTo(left: number, top: number): void {
    this.scroller.scrollTo({ left, top, behavior: 'instant' })
    this.stood = this.standing()
  }

  private standing(): BookView['stood'] {
    const { scrollLeft: left, scrollTop: top, clientWidth, clientHeight } = this.scroller
    return { left, top, sizes: [clientWidth, clientHeight, this.book.offsetWidth, this.book.offsetHeight].join() }
  }

  private get turn(): number {
    return this.scroller.clientWidth + GAP
  }

  private pageOf(left: number): number {
    return Math.max(0, Math.floor((left - this.scroller.getBoundingClientRect().left + this.scroller.scrollLeft + 1) / this.turn))
  }

  /** The pages of the section on this screen. One in a text that scrolls. */
  pageNow(): { page: number; count: number } {
    const { scroller } = this
    if (this.pages) return { page: Math.round(scroller.scrollLeft / this.turn) + 1, count: Math.max(1, Math.round((scroller.scrollWidth + GAP) / this.turn)) }
    return { page: 1, count: 1 }
  }

  /** The way through the section, from 0 to 1. */
  progress(): number {
    const { scroller } = this
    const most = this.pages ? scroller.scrollWidth - scroller.clientWidth : scroller.scrollHeight - scroller.clientHeight
    return most < 1 ? 1 : (this.pages ? scroller.scrollLeft : scroller.scrollTop) / most
  }

  /** Moves the text. False at the end of the section in that direction. */
  move(move: Move): boolean {
    const { scroller } = this
    const on = move === 'forward' || move === 'down'
    const before = this.pages ? scroller.scrollLeft : scroller.scrollTop
    if (this.pages) {
      const next = this.pageNow().page - 1 + (on ? 1 : -1)
      if (next < 0 || next >= this.pageNow().count) return false
      scroller.scrollTo({ left: next * this.turn, behavior: 'instant' })
    } else {
      const way = move === 'forward' || move === 'back' ? Math.max(STEP, scroller.clientHeight * (1 - KEPT)) : STEP
      scroller.scrollBy({ top: on ? way : -way, behavior: 'instant' })
    }
    return Math.abs((this.pages ? scroller.scrollLeft : scroller.scrollTop) - before) >= 1
  }

  /** Where the reader is: the words that were asked for, or after a scroll the first ones in view. */
  get place(): number {
    return this.anchor
  }

  /** The first character in view. The boxes of the text follow each other, so half of them can be left out each time. */
  private placeNow(): number {
    const pieces = this.section?.pieces ?? []
    if (!pieces.length) return 0
    const view = this.scroller.getBoundingClientRect()
    const after = (box: DOMRect) => (this.pages ? box.right > view.left + 1 : box.bottom > view.top + 1)
    const first = (count: number, box: (index: number) => DOMRect | undefined) => {
      let low = 0
      let high = count - 1
      while (low < high) {
        const middle = (low + high) >> 1
        // Text that takes no room, such as the spaces between blocks, stands with what follows it.
        let seen = middle
        let there = box(seen)
        while (seen < high && (!there || (!there.width && !there.height))) there = box(seen += 1)
        if (there && after(there)) high = middle
        else low = Math.max(middle, seen) + 1
      }
      return Math.min(low, count - 1)
    }
    const range = document.createRange()
    const piece = pieces[first(pieces.length, (index) => {
      range.selectNodeContents(pieces[index]!.shown)
      return range.getBoundingClientRect()
    })]!
    return piece.start + first(piece.end - piece.start, (index) => {
      range.setStart(piece.shown, index)
      range.setEnd(piece.shown, index + 1)
      return range.getBoundingClientRect()
    })
  }

  rangeOf(start: number, end: number): Range | null {
    const { section } = this
    const first = section && pieceAt(section, start)
    const last = section && pieceAt(section, Math.max(start, end - 1))
    if (!first || !last) return null
    const range = document.createRange()
    range.setStart(first.shown, Math.min(start - first.start, first.shown.length))
    const drawing = section.drawings.get(last.shown)
    if (drawing) range.setEndAfter(drawing)
    else range.setEnd(last.shown, Math.min(end - last.start, last.shown.length))
    return range
  }

  /** The character at a point of the page's tree. */
  private characterAt(node: Node, inside: number, end: boolean): number {
    const pieces = this.section!.pieces
    for (const [text, drawing] of this.section!.drawings) {
      if (!drawing.contains(node)) continue
      const piece = pieces.find(({ shown }) => shown === text)!
      return end ? piece.end : piece.start
    }
    const own = node.nodeType === Node.TEXT_NODE ? pieces.find(({ shown }) => shown === node) : null
    if (own) return own.start + inside
    const point = document.createRange()
    point.setStart(node, inside)
    let low = 0
    let high = pieces.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (point.comparePoint(pieces[middle]!.shown, 0) < 0) low = middle + 1
      else high = middle
    }
    return pieces[low]?.start ?? this.section!.text.length
  }

  /** The words that the reader marked with the pointer or the keyboard. */
  selection(): { start: number; end: number } | null {
    const selection = document.getSelection()
    if (!this.section || !selection) return null
    const [range] = selection.getComposedRanges?.({ shadowRoots: [this.root] }) ?? []
    const { shown } = this.section
    if (!range || range.collapsed || !shown.contains(range.startContainer) || !this.book.contains(range.endContainer)) return null
    const start = this.characterAt(range.startContainer, range.startOffset, false)
    // A triple click ends before the first letter of the next paragraph.
    const end = shown.contains(range.endContainer) ? this.characterAt(range.endContainer, range.endOffset, true) : this.section.text.length
    return start < end ? { start, end } : null
  }

  mark(marks: readonly MarkOnText[]): void {
    paint(this, marks.flatMap(({ name, start, end }): Painted[] => {
      const range = this.rangeOf(start, end)
      return range ? [{ name, range }] : []
    }))
  }

  /** The boxes of a marked text in the pane. */
  boxes(start: number, end: number): DOMRect[] {
    const pane = this.host.getBoundingClientRect()
    return [...this.rangeOf(start, end)?.getClientRects() ?? []].map((box) => new DOMRect(box.x - pane.x, box.y - pane.y, box.width, box.height))
  }

  holds(start: number, end: number, x: number, y: number): boolean {
    return [...this.rangeOf(start, end)?.getClientRects() ?? []].some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)
  }

  destroy(): void {
    this.watcher.disconnect()
    this.scroller.removeEventListener('scroll', this.onScroll)
    for (const event of ['load', 'error']) this.book.removeEventListener(event, this.onPicture, true)
    paint(this, [])
  }
}
