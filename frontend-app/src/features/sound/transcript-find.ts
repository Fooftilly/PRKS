import type { TranscriptCue } from '../../api/recordings'
import { keyHas } from '../name-filter'
import { wordsKey } from '../search/found-text'

type Cues = readonly Pick<TranscriptCue, 'text'>[]

// As `prks.search_unbroken` joins a word that a line cuts.
const CUT = /(\p{L})[-\u2010\u00AD][ \t\r]*\n\s*(?=\p{Ll})/gu

const unbroken = (text: string) => text.replace(CUT, '$1').replaceAll('\u00AD', '')

/** The cues as the one text that the search index reads. */
export const wholeText = (cues: Cues): string => unbroken(cues.map(({ text }) => text).join('\n'))

/** A function that tells the cues which hold `query` only together with the next ones. */
export function spanFinder(cues: Cues): (query: string) => ReadonlySet<number> {
  const keys = cues.map(({ text }, at) => {
    const cut = /\p{L}[-\u2010\u00AD][ \t\r]*$/u.test(text) && /^\s*\p{Ll}/u.test(cues[at + 1]?.text ?? '')
    return wordsKey(unbroken(text)) + (cut ? '' : ' ')
  })
  const whole = keys.join('')
  return (query) => {
    const found = new Set<number>()
    const needle = wordsKey(query)
    if (!needle || !keyHas(whole, needle)) return found
    // Each word can be cut once.
    const most = 2 * needle.split(' ').length
    const has = (from: number, to: number) => keyHas(keys.slice(from, to + 1).join(''), needle)
    for (let from = 0; from < keys.length; from += 1) {
      let to = from
      while (to < keys.length && to - from < most && !has(from, to)) to += 1
      if (to === from || to === keys.length || to - from === most || has(from + 1, to)) continue
      for (let at = from; at <= to; at += 1) found.add(at)
    }
    return found
  }
}
