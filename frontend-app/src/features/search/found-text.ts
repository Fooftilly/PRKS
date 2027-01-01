import { keyHas, keyIs, keyStarts, nameFilterKey } from '../name-filter'
import { BROKEN_WORD, joined } from './broken-words'

export interface MatchPart {
  readonly text: string
  /** Words of the search. */
  readonly hit: boolean
}

interface SearchedWord {
  readonly key: string
  /** The one letter beside a sign, as in "o'neil": it is in too many other words. */
  readonly whole: boolean
}

const LETTER = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]$/u

/** The words of a search, cut at every space and sign. */
function searchedWords(query: string): SearchedWord[] {
  return query.split(/[\s\-_]+/).flatMap((typed) => {
    const words = typed.split(/[\p{P}\p{S}]+/u)
    return words.filter(Boolean).map((word) => ({ key: nameFilterKey(word), whole: words.length > 1 && LETTER.test(word) }))
  })
}

// A letter of a script that writes no spaces.
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Myanmar}\p{Script=Khmer}]/u

/** The words of `text` as keys, with one space between them: signs do not count. */
export const wordsKey = (text: string): string => nameFilterKey(text).replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()

/** Whether `text` has the whole words of `phrase` in their order, as the server finds a phrase: signs do not count. */
export function holdsPhrase(text: string, phrase: string): boolean {
  const words = wordsKey(phrase)
  if (!words) return false
  const letters = Array.from(words)
  const edge = (letter: string) => (NO_SPACES.test(letter) ? '' : ' ')
  return keyHas(` ${wordsKey(text)} `, edge(letters[0]!) + words + edge(letters.at(-1)!))
}

/** Where the first of `wanted` stands in a run of words. The run can be a whole text, if it is written without spaces. */
function placeInRun(run: string, wanted: readonly string[]): number {
  const letters = Array.from(run)
  let shortest = 0
  let longest = letters.length
  while (shortest < longest) {
    const middle = (shortest + longest) >> 1
    const key = nameFilterKey(letters.slice(0, middle).join(''))
    if (wanted.some((needle) => keyHas(key, needle))) longest = middle
    else shortest = middle + 1
  }
  const key = nameFilterKey(letters.slice(0, longest).join(''))
  const found = wanted.filter((needle) => keyHas(key, needle)).map((needle) => Array.from(needle).length)
  return letters.slice(0, Math.max(0, longest - Math.max(0, ...found))).join('').length
}

const WORD_BREAK = /([^\p{L}\p{N}\p{M}]+)/u
const PIECES = new RegExp(`${BROKEN_WORD.source}|[\\p{L}\\p{N}\\p{M}]+|[^\\p{L}\\p{N}\\p{M}]+`, 'gu')

/** `text` in parts: each run of words that hold a word of the search is one hit. `starts`: only words that start with one, as the server finds long texts. */
export function matchParts(text: string, query: string, starts = false): MatchPart[] {
  const wanted = searchedWords(query)
  const holds = (word: string): boolean => {
    const key = nameFilterKey(word)
    return wanted.some((needle) => (needle.whole ? keyIs : starts ? keyStarts : keyHas)(key, needle.key))
  }
  const parts: { text: string; hit: boolean }[] = []
  const pieces = [...text.matchAll(PIECES)].flatMap(([piece]) => (piece.includes('\n') && !holds(joined(piece)) ? piece.split(WORD_BREAK) : piece))
  for (const piece of pieces.filter(Boolean)) {
    const hit = /[\p{L}\p{N}]/u.test(piece) && holds(joined(piece))
    const last = parts.at(-1)
    const before = parts.at(-2)
    if (hit && last && !last.hit && before?.hit && !/[\p{L}\p{N}]/u.test(last.text)) {
      parts.splice(-2, 2, { text: before.text + last.text + piece, hit: true })
    } else if (last && last.hit === hit) last.text += piece
    else parts.push({ text: piece, hit })
  }
  return parts
}

/** The part of a long text that holds its first hit, cut between words. */
export function foundExcerpt(text: string, query: string, max: number): MatchPart[] {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= max) return matchParts(line, query)
  const whole = matchParts(line, query)
  const hit = whole.findIndex((part) => part.hit)
  const at = hit < 0 ? 0 : whole.slice(0, hit).reduce((sum, part) => sum + part.text.length, 0)
    + (whole[hit]!.text.length > max / 3 ? placeInRun(whole[hit]!.text, searchedWords(query).filter(({ whole }) => !whole).map(({ key }) => key)) : 0)
  const wish = Math.min(Math.max(0, at - Math.floor(max / 3)), line.length - max)
  // A text without spaces, such as Chinese, is cut between two characters.
  const from = wish && at < max * 0.8 ? 0 : cut(line, wish)
  const end = from + max >= line.length ? line.length : Math.max(cutBefore(line, from + max), from + 1)
  return matchParts(`${from ? '…' : ''}${line.slice(from, end).trim()}${end < line.length ? '…' : ''}`, query)
}

function cut(line: string, at: number): number {
  if (!at) return 0
  const space = line.indexOf(' ', at)
  return space >= 0 && space - at < 40 ? space + 1 : inside(line, at)
}

function cutBefore(line: string, at: number): number {
  const space = line.lastIndexOf(' ', at)
  return at - space < 40 ? space : inside(line, at)
}

/** Never between the halves of one character. */
function inside(line: string, at: number): number {
  return /[\uDC00-\uDFFF]/.test(line[at] ?? '') ? at - 1 : at
}
