/** The form in which a Passage or a highlight goes into a note: the text, then a link to its place. */
import { t } from '../../i18n'
import { chapterOf, excerpt, type PassagePlaceNames } from './model'

interface Author {
  role_type?: unknown
  credit_name?: unknown
  last_name?: unknown
  first_name?: unknown
}

export interface CitedWork {
  title?: unknown
  author_text?: unknown
  year?: unknown
  published_date?: unknown
  roles?: unknown
}

export type CitedPages = PassagePlaceNames

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function lastWord(name: string): string {
  return name.split(/\s+/).at(-1) ?? ''
}

/** "Chalmers, David" and "David Chalmers" are both Chalmers. */
function familyName(person: string): string {
  return person.includes(',') ? person.split(',')[0]!.trim() : lastWord(person.trim())
}

/** One person can be "van der Waals, Johannes Diderik": a comma does not part two of them. */
function namesIn(line: string): string[] {
  return line.split(/\s*;\s*|\s+(?:and|&)\s+/).map(familyName).filter(Boolean)
}

function authorsOf(work: CitedWork): string[] {
  const roles = Array.isArray(work.roles) ? (work.roles as Author[]) : []
  const names = roles
    .filter((role) => role?.role_type === 'Author')
    .map((role) => text(role.credit_name) ? familyName(text(role.credit_name)) : text(role.last_name) || text(role.first_name))
    .filter(Boolean)
  return names.length ? names : namesIn(text(work.author_text))
}

function pagesOf(place: CitedPages): string {
  const chapter = chapterOf(place)
  if (chapter !== null) {
    const { page_label_start: from, page_label_end: to } = place
    if (!from) return excerpt(chapter, 60)
    return !to || from === to ? t('passages.saved.page', { page: from }) : t('passages.saved.pages', { first: from, last: to })
  }
  const first = place.page_label_start || String(place.page_index_start + 1)
  const last = place.page_label_end || String(place.page_index_end + 1)
  return place.page_index_start === place.page_index_end
    ? t('passages.saved.page', { page: first })
    : t('passages.saved.pages', { first, last })
}

/** "Chalmers 1995, p. 4". A file without an author gives its title. */
export function citeLabel(work: CitedWork, place: CitedPages): string {
  const authors = authorsOf(work)
  const [first = '', second = ''] = authors
  const who = authors.length > 2
    ? t('passages.saved.manyAuthors', { first })
    : authors.length === 2 ? t('passages.saved.twoAuthors', { first, second }) : first || excerpt(text(work.title), 40)
  const year = /\d{4}/.exec(`${text(work.published_date)} ${String(work.year ?? '')}`)?.[0] ?? ''
  return [[who, year].filter(Boolean).join(' '), pagesOf(place)].filter(Boolean).join(', ')
}

/** The text as it is, where the note would read a mark or an address of its own. */
function plain(line: string): string {
  return line
    .trim()
    .replace(/[\\`*_[\]<$~]/g, '\\$&')
    .replace(/&(?=#?\w+;)/g, '\\&')
    .replace(/={2,}/g, (signs) => '\\='.repeat(signs.length))
    .replace(/:(?=\/\/)|(?<=\bwww)\.|(?<=\S)@(?=\S)/gi, '\\$&')
    .replace(/^([#+\-=>|])/, '\\$1')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
}

/**
 * The marked text as a Markdown quote, with the link as its last line. `target`
 * is what a `[[…]]` link names, for example `passage:PS-…`.
 */
export function quoteMarkup(quote: string, target: string, label: string): string {
  const paragraphs = quote
    .split(/\r?\n[^\S\n]*\r?\n/)
    .map((paragraph) => paragraph.split(/\r?\n/).map(plain).filter(Boolean).join('  \n'))
    .filter(Boolean)
  const link = `([[${target}|${label.replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim()}]])`
  return [...paragraphs, link].join('\n\n').split('\n').map((line) => line ? `> ${line}` : '>').join('\n')
}
