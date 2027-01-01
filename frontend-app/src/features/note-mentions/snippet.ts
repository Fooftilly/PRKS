import type { NoteMentions } from '../../api/generated/openapi'

export type Occurrence = NoteMentions['mentions'][number]['occurrences'][number]

const LINK = /\[\[([^[\]]+)\]\]/g

/** What a reader sees of `[[target|label]]`. */
function label(marker: string): string {
  const inner = marker.slice(2, -2)
  const pipe = inner.indexOf('|')
  const target = (pipe < 0 ? inner : inner.slice(0, pipe)).trim()
  const shown = pipe < 0 ? '' : inner.slice(pipe + 1).trim()
  if (shown) return shown
  const encoded = /^concept-encoded:(.*)$/.exec(target)
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1]!)
    } catch {
      return target
    }
  }
  return target.replace(/^(?:concept|argument|pdf|work|person|note):/i, '')
}

// The server cuts at a number of letters, which can be inside a word or inside another link.
const opening = (text: string) => text.replace(/^…(?:[^[\]]*?\|)?([^[\]|]*)\]\]/, '…$1').replace(/^…\S{1,20}\s+/, '… ')
const closing = (text: string) => text.replace(/\[\[(?:[^[\]|]*\|)?([^[\]]*)…$/, (_, shown: string) => (/^\w+:/.test(shown) ? '…' : `${shown}…`))
  .replace(/\s+\S{1,20}…$/, ' …')

export interface SnippetParts { before: string; link: string; after: string; marker: string }

/**
 * The text around a link to the record `name`, with the label of each link in
 * place of its marker. Null without a text.
 */
export function snippetParts({ snippet, start, end, snippet_start: offset }: Occurrence, name: string): SnippetParts | null {
  // The offsets count code points.
  const letters = Array.from(snippet)
  const marker = letters.slice(offset, offset + end - start).join('')
  if (!marker.startsWith('[[') || !marker.endsWith(']]')) return null
  return {
    before: opening(letters.slice(0, offset).join('')).replace(LINK, label),
    // A link that has only the id reads as the record's name, as in the preview.
    link: /^\[\[(?:work|person|note):[^|]*\]\]$/.test(marker) ? name : label(marker),
    after: closing(letters.slice(offset + end - start).join('')).replace(LINK, label),
    marker,
  }
}
