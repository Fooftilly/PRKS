/** Find in a whole book: its sections one after the other, without a wait of the page. */
import { shallowRef } from 'vue'
import { findWords, plainLetters } from './marks'
import type { Book } from './package'
import { chapterAt } from './place'
import { readSection, sectionText } from './section'

export interface Hit {
  readonly section: number
  readonly start: number
  readonly end: number
  readonly before: string
  readonly words: string
  readonly after: string
  /** The chapter it stands in, or an empty text. */
  readonly chapter: string
}

export const MOST_HITS = 500
const AROUND = 60

/** One line of the text. Two paragraphs can touch without a space in the file. */
function line(text: string, breaks: readonly number[], start: number, end: number): string {
  const cuts = [start, ...breaks.filter((at) => at > start && at < end), end]
  return cuts.slice(1).map((cut, index) => text.slice(cuts[index], cut)).join(' ').replace(/\s+/g, ' ')
}

function around({ text, breaks }: Pick<ReturnType<typeof sectionText>, 'text' | 'breaks'>, start: number, end: number): Pick<Hit, 'before' | 'words' | 'after'> {
  const before = `${line(text, breaks, Math.max(0, start - AROUND), start)}${breaks.includes(start) ? ' ' : ''}`
  const after = `${breaks.includes(end) ? ' ' : ''}${line(text, breaks, end, Math.min(text.length, end + AROUND))}`
  return {
    before: start > AROUND ? `…${before.replace(/^\S*\s/, '')}` : before.trimStart(),
    words: line(text, breaks, start, end),
    after: end + AROUND < text.length ? `${after.replace(/\s\S*$/, '')}…` : after.trimEnd(),
  }
}

/** The text with a space at each break, where the words of two blocks touch, and the way back to the places of the text. */
function parted(text: string, breaks: readonly number[]): { text: string; back: (at: number) => number } {
  const cuts = [...new Set(breaks)].sort((one, other) => one - other)
  const spaces = cuts.map((at, index) => at + index)
  let out = ''
  let from = 0
  for (const at of cuts) {
    out += `${text.slice(from, at)} `
    from = at
  }
  return { text: out + text.slice(from), back: (at) => {
    let [low, high] = [0, spaces.length]
    while (low < high) {
      const middle = (low + high) >> 1
      if (spaces[middle]! < at) low = middle + 1
      else high = middle
    }
    return at - low
  } }
}

export function useBookSearch() {
  const hits = shallowRef<readonly Hit[]>([])
  const running = shallowRef(false)
  /** What the hits are for. */
  const words = shallowRef('')
  const texts = new Map<number, ReturnType<typeof sectionText> & { letters: string; back: (at: number) => number }>()
  let turn = 0

  async function textOf(book: Book, section: number) {
    const held = texts.get(section)
    if (held) return held
    const whole = sectionText(await readSection(book, section))
    const { text, back } = parted(whole.text, whole.breaks)
    const read = { ...whole, letters: plainLetters(text), back }
    texts.set(section, read)
    return read
  }

  /** Finds the first of `wanted` that the book has. */
  async function find(book: Book, wanted: readonly string[]): Promise<void> {
    const mine = ++turn
    hits.value = []
    words.value = wanted[0] ?? ''
    running.value = !!wanted.some((text) => text.trim())
    for (const text of running.value ? wanted : []) {
      let found: Hit[] = []
      for (let section = 0; section < book.sections.length && found.length < MOST_HITS; section += 1) {
        // A section that cannot be read has no hits; the reader tells of it when it is opened.
        const read = await textOf(book, section).catch(() => null)
        if (mine !== turn) return
        const here = read ? findWords(read.letters, text, MOST_HITS - found.length).map(({ start, end }) => ({ start: read.back(start), end: read.back(end) })) : []
        if (!here.length) continue
        found = [...found, ...here.map(({ start, end }) => ({
          section, start, end, ...around(read!, start, end),
          chapter: book.contents[chapterAt(book, { number: section, places: read!.places }, start)]?.label ?? '',
        }))]
        hits.value = found
      }
      if (found.length) {
        words.value = text
        break
      }
    }
    running.value = false
  }

  return { hits, running, words, find }
}
