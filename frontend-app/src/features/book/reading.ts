/** An open book in a pane: the file, the section on the screen and the way through it. */
import { computed, onBeforeUnmount, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { prksApiDownload } from '../../api/http'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'
import { bookLook } from './look'
import { openBook, type Book, type Target } from './package'
import { chapterAt, lineAt, PrintedPages, type BookPlace } from './place'
import { openSection, type Section } from './section'
import { openText } from '../text-file/text-book'
import { BookView, type Move } from './view'
import { BookProblem } from './zip'

export interface BookFile {
  readonly url: string
  readonly format: Book['format']
  readonly assetId: string
}

const MOST_STEPS = 50

export function useReading(file: BookFile, host: Ref<HTMLElement | null>, first: () => BookPlace | null) {
  const book = shallowRef<Book | null>(null)
  const section = shallowRef<Section | null>(null)
  const problem = shallowRef<{ readonly text: LiveText; readonly retry: boolean } | null>(null)
  const opening = shallowRef(true)
  /** Where the reader stands. `share` is the part of the book that is read, from 0 to 1. */
  const now = shallowReactive({ at: 0, page: 1, pages: 1, share: 0, label: '', moves: 0 })
  /** The book has the numbers of printed pages. */
  const paged = shallowRef(false)
  const steps = shallowReactive({ back: [] as BookPlace[], forward: [] as BookPlace[] })
  const view = shallowRef<BookView | null>(null)
  let printed: PrintedPages | null = null
  /** How much of the book stands before each section, and all of it. */
  let starts: number[] = []
  let turn = 0
  let labels = 0
  let asked = 0
  const end = new AbortController()

  const chapter = computed(() => (book.value && section.value ? chapterAt(book.value, section.value, now.at) : -1))
  const chapterName = computed(() => {
    if (!book.value?.lines) return book.value?.contents[chapter.value]?.label ?? ''
    return section.value ? t('book.line', { line: lineAt(book.value, section.value, now.at) }) : ''
  })

  async function open(): Promise<void> {
    opening.value = true
    problem.value = null
    try {
      const { pathname, searchParams } = new URL(file.url, location.origin)
      const { blob } = await prksApiDownload(pathname, { query: Object.fromEntries(searchParams), signal: end.signal })
      const read = await (file.format === 'epub' ? openBook(blob) : openText(blob, file.format))
      if (end.signal.aborted) return
      book.value = read
      printed = new PrintedPages(read)
      paged.value = !!read.pages.length
      starts = read.sections.reduce((sums, { name }) => [...sums, sums.at(-1)! + read.zip.sizeOf(name) + 1], [0])
      view.value = new BookView(host.value!, moved)
      const start = first()
      await show(start && start.section < read.sections.length ? start : { section: 0, at: 0 })
    } catch (error) {
      if (end.signal.aborted) return
      opening.value = false
      const fault = error instanceof BookProblem ? error.fault : null
      problem.value = {
        text: fault === 'protected' ? () => t('book.protected') : fault ? () => t('book.damaged') : requestFailureText(error, () => t('book.offline')),
        retry: !fault,
      }
    }
  }

  /** Shows a place. Its section is read when another one is on the screen. False when a newer wish came first. */
  async function show(place: BookPlace | Target, atEnd = false): Promise<boolean> {
    const mine = ++turn
    if (!book.value || !view.value || !book.value.sections[place.section]) return false
    let next = section.value
    if (next?.number !== place.section) {
      opening.value = true
      problem.value = null
      try {
        next = await openSection(book.value, place.section)
      } catch (error) {
        if (mine !== turn || end.signal.aborted) return false
        opening.value = false
        section.value?.close()
        section.value = null
        lost = place.section
        view.value.clear()
        problem.value = { text: error instanceof BookProblem ? () => t('book.partDamaged') : () => t('book.offline'), retry: false }
        return false
      }
      if (mine !== turn || end.signal.aborted) {
        next.close()
        return false
      }
      section.value?.close()
      section.value = next
      view.value.show(next, 0)
      view.value.flow(bookLook.flow === 'pages')
    }
    // The section on the screen can be asked for again while another one is still read.
    opening.value = false
    const at = atEnd ? Math.max(0, next.text.length - 1) : 'at' in place ? place.at : place.id ? next.places.get(place.id) ?? 0 : 0
    view.value.go(at)
    return true
  }
  /** The section that could not be read: the way through the book goes on from there. */
  let lost = 0
  const number = () => section.value?.number ?? lost

  /** Goes to a place that is not beside this one, and remembers the way back. */
  async function jump(place: BookPlace | Target): Promise<boolean> {
    const from = here()
    const shown = await show(place)
    if (shown && from) {
      steps.back = [...steps.back, from].slice(-MOST_STEPS)
      steps.forward = []
    }
    return shown
  }
  function step(way: 'back' | 'forward'): void {
    const other = way === 'back' ? 'forward' : 'back'
    const place = steps[way].at(-1)
    const from = here()
    if (!place || !from) return
    steps[way] = steps[way].slice(0, -1)
    steps[other] = [...steps[other], from]
    void show(place)
  }

  const here = (): BookPlace | null => (section.value ? { section: section.value.number, at: now.at } : null)

  const canMove = (by: 1 | -1) => !!book.value?.sections[number() + by]
  function nextSection(by: 1 | -1, atEnd = false): void {
    if (canMove(by)) void show({ section: number() + by, at: 0 }, atEnd)
  }
  function move(way: Move): void {
    if (opening.value || view.value?.move(way)) return
    const on = way === 'forward' || way === 'down'
    // An arrow that stays down would leave the section before the reader sees its end.
    if (bookLook.flow === 'pages' || way === 'forward' || way === 'back') nextSection(on ? 1 : -1, !on)
  }
  function toEnd(last: boolean): void {
    if (book.value) void jump({ section: last ? book.value.sections.length - 1 : 0, at: 0 }).then((shown) => { if (shown && last) void show({ section: number(), at: 0 }, true) })
  }

  function moved(): void {
    const { value: shown } = section
    if (!shown || !book.value || !view.value) return
    now.moves += 1
    now.at = view.value.place
    const { page, count } = view.value.pageNow()
    now.page = page
    now.pages = count
    const from = starts[shown.number]!
    now.share = (from + view.value.progress() * (starts[shown.number + 1]! - from)) / starts.at(-1)!
    const mine = ++labels
    void pageLabel(now.at).then(async (label) => {
      if (mine === labels) now.label = label
      if (!paged.value && (label || await printed?.has(shown))) paged.value = true
    })
  }

  /** The printed page at a place of the open section, or an empty text. */
  const pageLabel = (at: number): Promise<string> => (printed && section.value ? printed.at(section.value, at) : Promise.resolve(''))

  /** Where a printed page starts. Null when the book has no such page, undefined when a newer wish came first. */
  async function printedPage(name: string): Promise<BookPlace | Target | null | undefined> {
    const [mine, before] = [++asked, turn]
    const place = await printed?.find(name)
    return mine === asked && before === turn ? place : undefined
  }

  watch(bookLook, () => {
    view.value?.flow(bookLook.flow === 'pages')
  }, { flush: 'post' })
  const connected = useConnected()
  watch(connected, (is) => { if (is && problem.value?.retry) void open() })
  onBeforeUnmount(() => {
    turn += 1
    end.abort()
    view.value?.destroy()
    section.value?.close()
  })

  return { book, section, view, problem, opening, now, steps, chapter, chapterName, open, show, jump, step, here, move, nextSection, canMove, toEnd, pageLabel, paged, printedPage }
}

export type Reading = ReturnType<typeof useReading>
