/** Finds a marked text again: by its CFI, else by its characters, else by its words. */
import { isHidden, readable, type Section } from './section'
import { placeOfCfi } from './cfi'

export interface MarkedText {
  readonly start: number
  readonly end: number
  readonly cfi: string
  readonly quote: string
  readonly prefix?: string
}

/** The words alone: a book can hold a line break where the quote has a space. */
const bare = (text: string) => text.replace(/\s+/g, '')

export function findMarked(section: Section, mark: MarkedText): { start: number; end: number } | null {
  const wanted = bare(mark.quote)
  if (!wanted) return null
  const holds = (place: { start: number; end: number } | null) => !!place
    && (bare(section.text.slice(place.start, place.end)) === wanted || bare(readable(section, place.start, place.end)) === wanted)
  const named = placeOfCfi(section, mark.cfi)
  if (holds(named)) return named
  const counted = { start: mark.start, end: mark.end }
  if (holds(counted)) return counted

  const places: number[] = []
  let words = ''
  for (const piece of section.pieces) {
    if (isHidden(piece)) continue
    for (let at = piece.start; at < piece.end; at += 1) {
      if (!section.text[at]!.trim()) continue
      words += section.text[at]
      places.push(at)
    }
  }
  const before = bare(mark.prefix ?? '')
  let found = words.indexOf(before + wanted)
  if (found >= 0) found += before.length
  else found = words.indexOf(wanted)
  return found < 0 ? null : { start: places[found]!, end: places[found + wanted.length - 1]! + 1 }
}

/** Stands in the place of a mark that a letter lost. */
const NO_LETTER = '\0'

/** Letters without case and marks, so that "sola" finds "Šola". Each letter keeps its place, also when its mark is a sign of its own. */
export function plainLetters(text: string): string {
  let out = ''
  for (const [letter] of text.matchAll(/[^][\u0300-\u036f]*/gu)) {
    const plain = letter.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('en').replace('đ', 'd')
    out += plain && plain.length <= letter.length ? plain.padEnd(letter.length, NO_LETTER) : letter
  }
  return out.replace(/\s/g, ' ')
}

export interface Found {
  readonly start: number
  readonly end: number
}

/** The places that hold the words, where any run of spaces is one. */
export function findWords(letters: string, words: string, most: number): Found[] {
  const wanted = plainLetters(words).replaceAll(NO_LETTER, '').trim()
  if (!wanted) return []
  const pattern = new RegExp(wanted.split(/ +/).map((word) => word.replace(/[^]/gu, (letter) => `${letter.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\0*`)).join(' +'), 'g')
  const found: Found[] = []
  for (const match of letters.matchAll(pattern)) {
    if (found.push({ start: match.index, end: match.index + match[0].length }) === most) break
  }
  return found
}
