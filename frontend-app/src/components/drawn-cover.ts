/**
 * The drawn cover of a file without a picture. The same title and type always
 * give the same cover, so nothing is stored. Units: the cover is 120 x 156.
 */

import { joinFacts } from '../i18n/bidi'

export interface DrawnCover {
  paper: string
  ink: string
  /** One path for the whole pattern: a page of cards stays light. */
  art: string
  /** The pattern is filled, or drawn with a line this wide. */
  line: number | null
}

/** FNV-1a, 32 bits. */
export function seedOf(text: string): number {
  let hash = 0x811c9dc5
  for (const letter of text.normalize('NFC')) hash = Math.imul(hash ^ letter.codePointAt(0)!, 0x01000193)
  return hash >>> 0
}

/** Mulberry32: numbers from 0 to 1 that depend on the seed alone. */
export function numbers(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const upTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index)
const circle = (x: number, y: number, r: number): string => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`

type Pattern = (next: () => number) => Pick<DrawnCover, 'art' | 'line'>
/** They fill the lower part, from 94 down. */
const PATTERNS: readonly Pattern[] = [
  (next) => {
    const x = Math.round(30 + next() * 65)
    return { line: 1.6, art: upTo(6).map((i) => circle(x, 156, (i + 1) * 9)).join('') }
  },
  () => ({ line: 1.6, art: upTo(9).map((i) => `M${i * 20 - 30} 156l46-60`).join('') }),
  (next) => ({
    line: null,
    art: upTo(28).map((i) => next() < 0.72 ? circle(15 + Math.floor(i / 4) * 15, 101 + (i % 4) * 15, [2, 3.5, 5][Math.floor(next() * 3)]) : '').join(''),
  }),
  () => ({ line: 1.6, art: upTo(6).map((i) => `M0 ${102 + i * 10}q15-10 30 0t30 0 30 0 30 0`).join('') }),
  (next) => ({ line: 7, art: upTo(8).map((i) => `M${14 + i * 13} 156v-${Math.round(12 + next() * 44)}`).join('') }),
  (next) => ({ line: 6, art: upTo(4).map((i) => `M${Math.round(8 + next() * 42)} ${106 + i * 14}h${Math.round(30 + next() * 32)}`).join('') }),
]

/** `part` of `colour` on white or black, as `#rrggbb`. */
function on(ground: 0 | 255, colour: string, part: number): string {
  return `#${[1, 3, 5].map((at) => Math.round(parseInt(colour.slice(at, at + 2), 16) * part + ground * (1 - part)).toString(16).padStart(2, '0')).join('')}`
}

export function drawnCover(title: string, type: string | null | undefined): DrawnCover {
  const meta = window.prksDocTypeMeta?.(type)
  const seed = seedOf(title)
  return {
    paper: on(255, meta?.color ?? '#78716c', 0.18),
    ink: on(0, meta?.border ?? '#44403c', 0.8),
    ...PATTERNS[seed % PATTERNS.length](numbers(seed)),
  }
}

const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u
/** Broad letters of an alphabet, then its capitals. */
const BROAD = /[MWmw@%—…ЖМШЩЮФЫЉЊжмшщюфыљњ]/u
const CAPITAL = /\p{Lu}/u
const widthOf = (letter: string): number => (WIDE.test(letter) ? 1.8 : BROAD.test(letter) ? 1.75 : CAPITAL.test(letter) ? 1.3 : 1)

/** The longest start of `text` that is not wider than `room`. A title can have 64 KiB, so nothing reads the rest. */
function start(text: string, room: number): string {
  let wide = 0
  for (const { segment, index } of letters.segment(text)) {
    wide += widthOf(segment)
    if (wide > room) return text.slice(0, index)
  }
  return text
}
const fits = (text: string, room: number): boolean => start(text, room).length === text.length

export function shorten(text: string, room: number): string {
  return fits(text, room) ? text : `${start(text, room - 1).replace(/[\s,;:.]+$/, '')}…`
}

/** The author and the year. A long name becomes shorter, so that the year stays. A long year has lines of its own. */
export function creditLines(credit: string, year: string, room = 21): string[] {
  if (!fits(year, room - 8)) return [...(credit ? [shorten(credit, room)] : []), ...titleLines(year, room, Infinity)]
  const taken = Array.from(letters.segment(year && ` · ${year}`)).reduce((sum, { segment }) => sum + widthOf(segment), 0)
  return [joinFacts([shorten(credit, room - taken), year])].filter(Boolean)
}

/** The title in lines of about `room` letters. A longer word continues on the next line. */
export function titleLines(title: string, room = 15, most = 4): string[] {
  const lines: string[] = []
  // A letter is at least 1 wide, so the lines and the one after them end before this.
  const words = start(title.trim().replace(/\s+/g, ' '), 2 * (most + 1) * (room + 1))
  for (let word of words.split(' ')) {
    const last = lines.at(-1)
    if (last !== undefined && fits(`${last} ${word}`, room)) {
      lines[lines.length - 1] = `${last} ${word}`
      continue
    }
    while (!fits(word, room) && lines.length <= most) {
      const plain = WIDE.test(word)
      const part = start(word, plain ? room : room - 1)
      lines.push(plain ? part : `${part}-`)
      word = word.slice(part.length)
    }
    if (word) lines.push(word)
  }
  if (lines.length <= most) return lines
  return [...lines.slice(0, most - 1), shorten(`${lines[most - 1]} ${lines[most]}`, room)]
}
