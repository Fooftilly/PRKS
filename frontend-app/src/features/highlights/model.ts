import type { Highlight, HighlightList, HighlightWork } from '../../api/generated/openapi'
import { t } from '../../i18n'
import { keyHas, nameFilterKey, textsMatch } from '../name-filter'
import { citeLabel, linkMarkup, plainMarkup, quoteMarkup } from '../passages/quote'
import { PHRASE } from '../search/bangs'

export type { Highlight, HighlightList, HighlightWork }

export type HighlightScope =
  | { kind: 'work' | 'folder' | 'project'; id: string }
  | { kind: 'library' }

/** The name of a scope in the menu and in the offline store. */
export function scopeKey(scope: HighlightScope): string {
  return scope.kind === 'library' ? 'library' : `${scope.kind}:${scope.id}`
}

export function scopeQuery(scope: HighlightScope): Record<string, string> {
  return scope.kind === 'library' ? {} : { [`${scope.kind}_id`]: scope.id }
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'

export function isHighlightList(value: unknown): value is HighlightList {
  return isObject(value) && typeof value.total === 'number' && Array.isArray(value.highlights) && Array.isArray(value.works)
    && value.highlights.every((row) => isObject(row) && typeof row.id === 'string' && typeof row.work_id === 'string'
      && typeof row.text === 'string' && typeof row.comment === 'string' && Number.isInteger(row.page_index))
    && value.works.every((work) => isObject(work) && typeof work.id === 'string')
}

/** What this device still sends about one highlight. `samePlaceAs` is the revision that marks the same place,
 * or null when it moved: a row of another revision can have the text of another place. */
export type Unsent = { gone: true } | { gone: false; comment: string; color: string; meaning: string; samePlaceAs: number | null }

/** What this device still sends about the saved Passages: their titles, and which are deleted. */
export interface UnsentPassages {
  readonly titles: ReadonlyMap<string, string>
  readonly gone: ReadonlySet<string>
}

/** The rows of Passages, and the highlights that name one, with these changes. */
export function withUnsentPassages(rows: readonly Highlight[], { titles, gone }: UnsentPassages): Highlight[] {
  return rows.flatMap((row) => {
    if (row.passage_id && gone.has(row.passage_id)) return row.type === 'passage' ? [] : [{ ...row, passage_id: '', passage: null }]
    const title = row.type === 'passage' ? titles.get(row.id) : undefined
    return [title === undefined ? row : { ...row, comment: title }]
  })
}

/** The Passage of a highlight in a row of its own, or null. */
export function passageOf(row: Highlight): Highlight | null {
  if (!row.passage) return null
  const { title, ...shown } = row.passage
  return { ...row, ...shown, id: row.passage_id, type: 'passage', comment: title, color: '', meaning: '', passage: null }
}

export function withUnsent(rows: readonly Highlight[], unsent: ReadonlyMap<string, Unsent>): Highlight[] {
  return rows.flatMap((row) => {
    const now = unsent.get(`${row.work_id}\n${row.id}`)
    if (!now) return [row]
    if (now.gone) return []
    const { comment, meaning, color, samePlaceAs } = now
    const moved = samePlaceAs === null || samePlaceAs !== row.revision
    return [{ ...row, comment, meaning, color: color || row.color, ...(moved ? { text: '', text_state: 'unread' as const } : {}) }]
  })
}

/** The words of a text with one space between them. */
function spaced(text: string): string {
  return nameFilterKey(text).replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()
}

// Scripts that write no spaces between words, as in prks.phrase_patterns.
const UNSPACED = '[฀-๿ກ-໿က-႟ក-៿぀-ヿ㐀-䶿一-鿿]'
const STARTS_UNSPACED = new RegExp(`^${UNSPACED}`)
const ENDS_UNSPACED = new RegExp(`${UNSPACED}$`)

/** A phrase as the server compares it (prks.phrase_patterns): whole words in this order, a hyphen as a space or as nothing. */
function phraseNeedles(phrase: string): string[] {
  return [phrase, phrase.replace(/(\p{L})[-‐](?=\p{L})/gu, '$1')].map(spaced).filter(Boolean)
    .map((words) => `${STARTS_UNSPACED.test(words) ? '' : ' '}${words}${ENDS_UNSPACED.test(words) ? '' : ' '}`)
}

/** The search without the server: the words are anywhere in the marked text or the comment, and each phrase is in one of them. */
export function matching(rows: readonly Highlight[], query: string, meaning: string): Highlight[] {
  const phrases = [...query.matchAll(PHRASE)].map((found) => phraseNeedles(found.slice(1).find((part) => part !== undefined)!))
    .filter((needles) => needles.length)
  const words = query.replace(PHRASE, ' ')
  const anyWord = /[\p{L}\p{N}]/u.test(words)
  return rows.filter((row) => {
    if (meaning && row.meaning !== meaning) return false
    if (!query.trim()) return true
    if (!anyWord && !phrases.length) return false
    const texts = [row.text, row.comment]
    if (anyWord && !textsMatch(texts, words)) return false
    if (!phrases.length) return true
    const keys = texts.map((text) => ` ${spaced(text)} `)
    return phrases.every((needles) => keys.some((key) => needles.some((needle) => keyHas(key, needle))))
  })
}

/** The record whose text takes the highlights. */
export interface HighlightsRecord {
  type: 'work' | 'concept' | 'position' | 'argument' | 'project'
  id: string
  name?: string
}

/** The name of a highlight in a link. Two files can hold one annotation id, so the file is in it. */
export function linkTarget(row: Highlight): string {
  return `${row.id}@${row.work_id}`
}

/** The annotations that a text links to. */
export function linkedHighlights(note: string): ReadonlySet<string> {
  return new Set(Array.from(note.matchAll(/\[\[pdf:([^\]|]+)/g), (match) => match[1]!.trim()))
}

/** An older link names no file: then each file that holds the id counts. */
export function isLinked(links: ReadonlySet<string>, row: Highlight): boolean {
  return links.has(linkTarget(row)) || links.has(row.id)
}

export function canInsert(row: Highlight): boolean {
  return !!row.text.trim() && row.text_state !== 'unread' && row.text_state !== 'failed'
}

export function citation(row: Highlight, work: HighlightWork | undefined): string {
  return citeLabel({ ...work, roles: work?.linked_people }, {
    page_index_start: row.page_index,
    page_index_end: row.page_index,
    page_label_start: row.page_label,
    page_label_end: row.page_label,
    chapter: row.chapter,
  })
}

/** The quote as a note takes it. The comment is the reader's own text, so it stands under the quote. */
export function noteMarkup(row: Highlight, work: HighlightWork | undefined, withComment: boolean): string {
  const quote = quoteMarkup(row.text, `pdf:${linkTarget(row)}`, citation(row, work))
  const comment = withComment ? plainMarkup(row.comment) : ''
  return comment ? `${quote}\n\n${comment}` : quote
}

/** The same for a text without Markdown: the sentence in quotation marks, then its source. */
export function plainTextMarkup(row: Highlight, work: HighlightWork | undefined, withComment: boolean): string {
  const quote = t('highlights.panel.plainQuote', { text: row.text.trim() })
  const comment = withComment ? row.comment.trim() : ''
  return `${quote} (${linkMarkup(`pdf:${linkTarget(row)}`, citation(row, work))})${comment ? `\n\n${comment}` : ''}`
}

/** Text around a new paragraph, so that it stands apart from its neighbours. */
export function asParagraph(before: string, paragraph: string, after: string, openEnd: boolean): string {
  const lead = before.trim() ? '\n'.repeat(Math.max(0, 2 - /\n*$/.exec(before)![0].length)) : ''
  const tail = after.trim() || openEnd ? '\n'.repeat(Math.max(0, 2 - /^\n*/.exec(after)![0].length)) : ''
  return lead + paragraph + tail
}
