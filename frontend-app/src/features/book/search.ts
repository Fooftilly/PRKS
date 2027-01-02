/** Find in a whole book: its sections one after the other, without a wait of the page. */
import { getCurrentScope, onScopeDispose, shallowRef } from 'vue'
import { findWords, plainLetters } from './marks'
import type { Book } from './package'
import { chapterAt } from './place'
import { hiddenParts, type TextRange } from './hidden'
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

const line = (text: string) => text.replace(/\s+/g, ' ')

function around(text: string, start: number, end: number): Pick<Hit, 'before' | 'words' | 'after'> {
  const before = line(text.slice(Math.max(0, start - AROUND), start))
  const after = line(text.slice(end, end + AROUND))
  return {
    before: start > AROUND ? `…${before.replace(/^\S*\s/, '')}` : before.trimStart(),
    words: line(text.slice(start, end)),
    after: end + AROUND < text.length ? `${after.replace(/\s\S*$/, '')}…` : after.trimEnd(),
  }
}

/** The text that a person sees, with a space at each break, where the words of two blocks touch, and the way back to the places of the whole text. */
function seen(text: string, breaks: readonly number[], hidden: readonly TextRange[]) {
  let out = ''
  /** Where each kept part starts, here and in the whole text. */
  const parts: { at: number; from: number; to: number }[] = []
  const keep = (from: number, to: number) => {
    if (from >= to) return
    parts.push({ at: out.length, from, to })
    out += text.slice(from, to)
  }
  let from = 0
  let next = 0
  for (const cut of [...new Set(breaks), text.length].sort((one, other) => one - other)) {
    for (; next < hidden.length && hidden[next]!.start < cut; next += 1) {
      keep(from, hidden[next]!.start)
      from = hidden[next]!.end
    }
    keep(from, cut)
    from = Math.max(from, cut)
    out += ' '
  }
  /** The place of a letter in the whole text; of a space at a break, the end of the words before it. */
  const back = (at: number) => {
    let [low, high] = [0, parts.length - 1]
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (parts[middle]!.at <= at) low = middle
      else high = middle - 1
    }
    const part = parts[low]!
    return Math.min(part.to, part.from + at - part.at)
  }
  return { text: out, back }
}

/** So many letters stay for the next search. A long book is read again. */
const MOST_HELD = 8_000_000

interface SectionWords extends ReturnType<typeof seen> {
  readonly letters: string
  readonly places: ReadonlyMap<string, number>
}

const NOTHING: SectionWords = { text: '', back: (at) => at, letters: '', places: new Map() }

export function useBookSearch(mostHeld = MOST_HELD) {
  const hits = shallowRef<readonly Hit[]>([])
  const running = shallowRef(false)
  /** What the hits are for. */
  const words = shallowRef('')
  const texts = new Map<number, SectionWords>()
  let held = 0
  let turn = 0
  let ended = false
  if (getCurrentScope()) onScopeDispose(() => {
    ended = true
    turn += 1
    texts.clear()
    hits.value = []
  })

  async function textOf(book: Book, section: number): Promise<SectionWords> {
    const known = texts.get(section)
    if (known) return known
    const source = await readSection(book, section)
    if (ended) return NOTHING
    const { text, breaks, places } = sectionText(source)
    const words = seen(text, breaks, await hiddenParts(book, section, source))
    const read = { ...words, letters: plainLetters(words.text), places }
    if (held + words.text.length <= mostHeld && !ended && !texts.has(section)) {
      held += words.text.length
      texts.set(section, read)
    }
    return read
  }

  /** Finds the first of `wanted` that the book has. */
  async function find(book: Book, wanted: readonly string[]): Promise<void> {
    if (ended) return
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
        const here = read ? findWords(read.letters, text, MOST_HITS - found.length) : []
        if (!here.length) continue
        found = [...found, ...here.map(({ start, end }) => {
          const from = read!.back(start)
          return {
            section, start: from, end: read!.back(end - 1) + 1, ...around(read!.text, start, end),
            chapter: book.contents[chapterAt(book, { number: section, places: read!.places }, from)]?.label ?? '',
          }
        })]
        hits.value = found
      }
      if (found.length) {
        words.value = text
        break
      }
    }
    running.value = false
  }

  /** Finds as `find`. Null also when `wishes` changed or another search began meanwhile: the reader went on without it. */
  async function findFirst(book: Book, wanted: readonly string[], wishes: () => number): Promise<Hit | null> {
    const before = wishes()
    const done = find(book, wanted)
    const mine = turn
    await done
    return mine === turn && before === wishes() ? hits.value[0] ?? null : null
  }

  return { hits, running, words, find, findFirst }
}
