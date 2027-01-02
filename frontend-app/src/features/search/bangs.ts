/**
 * Bangs: limits typed into the text of a search, such as `consciousness !a nagel !y 1970-1980`.
 * The server runs them (`backend/domain/search/bangs.py`, which gives the rules). Here they are
 * labels, the list that a typed "!" opens, and hints. `tests/fixtures/search_bangs.json` holds
 * both to one answer.
 */
import { workFormatLabel, type WorkFormat } from '../../domain/work-format'
import { t, type PlainMessageKey } from '../../i18n'

export type BangKind = 'author' | 'year' | 'journal' | 'tag' | 'notes' | 'highlights' | 'pdf' | 'status' | 'type' | 'format'

export interface Bang {
  readonly kind: BangKind
  /** The first name is the one that the list writes. */
  readonly names: readonly string[]
  readonly icon: string
  readonly label: PlainMessageKey
  readonly about: PlainMessageKey
}

export const BANGS: readonly Bang[] = [
  { kind: 'author', names: ['a', 'author'], icon: 'user', label: 'search.bang.label.author', about: 'search.bang.about.author' },
  { kind: 'year', names: ['y', 'year'], icon: 'calendar-plus', label: 'search.bang.label.year', about: 'search.bang.about.year' },
  { kind: 'journal', names: ['j', 'journal'], icon: 'book-open', label: 'search.bang.label.journal', about: 'search.bang.about.journal' },
  { kind: 'tag', names: ['t', 'tag'], icon: 'tag', label: 'search.bang.label.tag', about: 'search.bang.about.tag' },
  { kind: 'notes', names: ['n', 'notes'], icon: 'pen-line', label: 'search.bang.label.notes', about: 'search.bang.about.notes' },
  { kind: 'highlights', names: ['h', 'highlights'], icon: 'highlighter', label: 'search.bang.label.highlights', about: 'search.bang.about.highlights' },
  { kind: 'pdf', names: ['pdf'], icon: 'file-text', label: 'search.bang.label.pdf', about: 'search.bang.about.pdf' },
  { kind: 'status', names: ['s', 'status'], icon: 'activity', label: 'search.bang.label.status', about: 'search.bang.about.status' },
  { kind: 'type', names: ['type'], icon: 'library', label: 'search.bang.label.type', about: 'search.bang.about.type' },
  { kind: 'format', names: ['format'], icon: 'shapes', label: 'search.bang.label.format', about: 'search.bang.about.format' },
]

export interface Clause {
  readonly kind: BangKind
  readonly value: string
}

export interface BangSearch {
  /** What stands before the first bang. */
  readonly text: string
  readonly clauses: readonly Clause[]
}

/** Text in a pair of quotation marks, as the server's search reads it. */
export const PHRASE = /"([^"]*)"|[“”„‟]([^“”„‟"]*)[“”‟"]|«([^«»]*)»|»([^«»]*)«|「([^「」]*)」/gu
const WORD = /(?<!\S)!([A-Za-z]+)(?!\S)/gu
const BY_NAME = new Map(BANGS.flatMap((bang) => bang.names.map((name) => [name, bang] as const)))

interface Found {
  readonly name: string
  readonly start: number
  readonly end: number
  readonly bang: Bang | undefined
}

/** Every "!word" outside quotation marks. */
function bangWords(written: string): Found[] {
  const quoted = [...written.matchAll(PHRASE)].map((match) => [match.index, match.index + match[0].length] as const)
  return [...written.matchAll(WORD)]
    .filter((match) => !quoted.some(([start, end]) => start < match.index && match.index < end))
    .map((match) => ({
      name: match[0], start: match.index, end: match.index + match[0].length, bang: BY_NAME.get(match[1]!.toLowerCase()),
    }))
}

export function parseBangs(written: string): BangSearch {
  const found = bangWords(written).filter((word): word is Found & { bang: Bang } => !!word.bang)
  const clauses = found.map(({ bang, end }, at) => ({
    kind: bang.kind, value: written.slice(end, found[at + 1]?.start).trim(),
  }))
  return { text: written.slice(0, found[0]?.start).trim(), clauses: clauses.filter(({ value }) => value) }
}

/** The search without its text (`null`) or without one of its clauses. */
export function withoutPart(written: string, part: number | null): string {
  const { text, clauses } = parseBangs(written)
  const kept = clauses.filter((_, at) => at !== part).map(({ kind, value }) => `!${bangOf(kind).names[0]} ${value}`)
  return [part === null ? '' : text, ...kept].filter(Boolean).join(' ')
}

/** The one type or format that the search asks for, '' for none, and '*' for several or one that has no name. */
export function chosenKind(written: string, kind: 'type' | 'format'): string {
  const values = parseBangs(written).clauses.filter((clause) => clause.kind === kind).map(({ value }) => value)
  const keys = new Set(values.flatMap((value) => namedKeys(kind, value)))
  return !values.length ? '' : keys.size === 1 ? [...keys][0]! : '*'
}

/** The search with `value` as its only type or format, or without one. */
export function withKind(written: string, kind: 'type' | 'format', value: string): string {
  const { text, clauses } = parseBangs(written)
  const kept = [...clauses.filter((clause) => clause.kind !== kind), ...(value ? [{ kind, value }] : [])]
  return [text, ...kept.map((clause) => `!${bangOf(clause.kind).names[0]} ${clause.value}`)].filter(Boolean).join(' ')
}

/** A clause as a chip shows it: the name of its one type or format, else its own words. */
export function clauseText({ kind, value }: Clause): string {
  if (kind !== 'type' && kind !== 'format') return value
  const [key, more] = namedKeys(kind, value)
  if (!key || more) return value
  return kind === 'format' ? workFormatLabel(key as WorkFormat) : window.prksDocTypeMeta?.(key).label ?? value
}

export function bangOf(kind: BangKind): Bang {
  return BANGS.find((bang) => bang.kind === kind)!
}

/** The files that `!pdf` searches. */
const FILE_PLACES = ['pdf', 'book', 'text']

/** What the search looked for in one place: the clauses for that place, else the text. */
export function textToFindIn(written: string, place: string): string {
  const { text, clauses } = parseBangs(written)
  return clauses.filter(({ kind }) => kind === place || (kind === 'pdf' && FILE_PLACES.includes(place))).map(({ value }) => value).join(' ') || text
}

// -- the list that "!" opens ----------------------------------------------------------

export interface BangChoices {
  readonly start: number
  readonly choices: readonly Bang[]
}

/** What the "!" word that ends at `caret` can become. Null when there is none, or it is in quotation marks. */
export function bangChoices(written: string, caret = written.length): BangChoices | null {
  const before = written.slice(0, caret)
  const typed = /(?<!\S)!([A-Za-z]*)$/u.exec(before)
  if (!typed || /^\S/u.test(written.slice(caret))) return null
  const quoted = [...written.matchAll(PHRASE)].some((match) => match.index < typed.index && typed.index < match.index + match[0].length)
  const name = typed[1]!.toLowerCase()
  const choices = quoted ? [] : BANGS.filter((bang) => bang.names.some((each) => each.startsWith(name)))
  return choices.length ? { start: typed.index, choices } : null
}

/** The text with the chosen bang in place of the typed "!" word, and where the caret then is. */
export function completeBang(written: string, caret: number, start: number, bang: Bang): { text: string; caret: number } {
  const head = `${written.slice(0, start)}!${bang.names[0]} `
  return { text: head + written.slice(caret).trimStart(), caret: head.length }
}

// -- hints ----------------------------------------------------------------------------

const YEAR = '[0-9]{1,4}(?:\\s*(?:BCE?|CE|AD))?'
const SPAN = new RegExp(`^(?:(${YEAR})?\\s*[-–—]\\s*(${YEAR})?|${YEAR})$`, 'iu')

function yearNumber(year: string): number {
  return /BCE?$/iu.test(year) ? -parseInt(year, 10) : parseInt(year, 10)
}

export function isYearSpan(value: string): boolean {
  const match = SPAN.exec(value.trim())
  if (!match || /^[-–—\s]*$/u.test(value)) return false
  let start = match[1]
  let end = match[2]
  if (!start || !end) return true
  if (!/[a-z]/iu.test(start)) {
    const era = /[a-z]+$/iu.exec(end)?.[0] ?? ''
    if (!era && end.length < start.length) end = start.slice(0, start.length - end.length) + end
    start += era
  }
  return yearNumber(start) <= yearNumber(end)
}

const STATUSES: Readonly<Record<string, readonly string[]>> = {
  'Not Started': ['not started'], Planned: ['planned'], 'In Progress': ['in progress'], Completed: ['completed'], Paused: ['paused'],
}
const TYPES: Readonly<Record<string, readonly string[]>> = {
  article: ['article'], book: ['book'], booklet: ['booklet'], inbook: ['inbook', 'chapter'],
  incollection: ['incollection', 'in collection'], inproceedings: ['inproceedings', 'in proceedings', 'conference paper'],
  proceedings: ['proceedings'], manual: ['manual'], mastersthesis: ['mastersthesis', "master's thesis", 'masters thesis', 'thesis'],
  phdthesis: ['phdthesis', 'phd thesis', 'thesis', 'dissertation'], techreport: ['techreport', 'technical report', 'report'],
  unpublished: ['unpublished'], misc: ['misc'], online: ['online'], audio: ['audio', 'recording'], interview: ['interview'],
  archival: ['archival', 'archive document', 'archive'],
  film: ['film', 'movie'], lecture: ['lecture', 'talk'],
}
const FORMATS: Readonly<Record<WorkFormat, readonly string[]>> = {
  pdf: ['pdf'], video: ['video'], sound: ['sound', 'audio', 'recording'], pictures: ['pictures', 'picture', 'photos', 'scan'],
  ebook: ['ebook', 'e book', 'epub'], text: ['text', 'text file', 'markdown'], paper: ['paper', 'on paper'],
  none: ['none', 'no file', 'without a file'],
}
const NAMES = { status: STATUSES, type: TYPES, format: FORMATS }
type NamedKind = keyof typeof NAMES

/** The statuses, types or formats that `value` names, as the server reads it. */
export function namedKeys(kind: NamedKind, value: string): string[] {
  const wanted = value.trim().replace(/^"+|"+$/gu, '').toLowerCase().replace(/’/gu, "'").split(/[\s_-]+/u).join(' ')
  if (!wanted) return []
  const names = Object.entries<readonly string[]>(NAMES[kind])
  const whole = names.filter(([, all]) => all.includes(wanted))
  return (whole.length ? whole : names.filter(([, all]) => all.some((name) => name.startsWith(wanted)))).map(([key]) => key)
}

/** Why a bang does not limit the search as the user may expect. While `typing`, its words can still come. */
export function bangHints(written: string, typing = false): string[] {
  const words = bangWords(written)
  const hints: string[] = []
  for (const { name, bang } of words) if (!bang) hints.push(t('search.bang.hint.unknown', { bang: name }))
  const known = words.filter((word) => word.bang)
  known.forEach(({ name, end }, at) => {
    if (!typing && !written.slice(end, known[at + 1]?.start).trim()) hints.push(t('search.bang.hint.noWords', { bang: name }))
  })
  for (const { kind, value } of parseBangs(written).clauses) {
    if (kind === 'year' && !isYearSpan(value)) hints.push(t('search.bang.hint.year', { value }))
    if (kind === 'status' && !namedKeys(kind, value).length) hints.push(t('search.bang.hint.status', { value }))
    if (kind === 'type' && !namedKeys(kind, value).length) {
      hints.push(t(namedKeys('format', value).length ? 'search.bang.hint.typeIsFormat' : 'search.bang.hint.type', { value }))
    }
    if (kind === 'format' && !namedKeys(kind, value).length) hints.push(t('search.bang.hint.format', { value }))
  }
  return [...new Set(hints)]
}
