import type { Highlight, HighlightList, HighlightWork } from '../../api/generated/openapi'
import { textsMatch } from '../name-filter'
import { citeLabel, plainMarkup, quoteMarkup } from '../passages/quote'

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

/** The search without the server: the words are anywhere in the marked text or the comment. */
export function matching(rows: readonly Highlight[], query: string, meaning: string): Highlight[] {
  return rows.filter((row) => (!meaning || row.meaning === meaning)
    && (!query.trim() || textsMatch([row.text, row.comment], query)))
}

/** The name of a highlight in a link. Two files can hold one annotation id, so the file is in it. */
export function linkTarget(row: Highlight): string {
  return `${row.id}@${row.work_id}`
}

/** The annotations that a note links to. */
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
  })
}

/** The quote as a note takes it. The comment is the reader's own text, so it stands under the quote. */
export function noteMarkup(row: Highlight, work: HighlightWork | undefined, withComment: boolean): string {
  const quote = quoteMarkup(row.text, `pdf:${linkTarget(row)}`, citation(row, work))
  const comment = withComment ? plainMarkup(row.comment) : ''
  return comment ? `${quote}\n\n${comment}` : quote
}
