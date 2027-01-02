import { workFormat } from '../../domain/work-format'
import { isAfter, readYear, yearsBetween, type YearOf } from './years'

type Row = Readonly<Record<string, unknown>>

export interface TimelineMark {
  readonly workId: string
  readonly title: string
  readonly date: YearOf | null
  /** The date as the file has it, for a year that PRKS cannot place. */
  readonly dateText: string
  readonly docType: string
  readonly status: string
  /** False for an entry without a file in PRKS. */
  readonly stored: boolean
  /** The person's roles in the file. */
  readonly roles: readonly string[]
}

export interface TimelineRow {
  /** Empty for the row of the files without a linked person. */
  readonly personId: string
  readonly name: string
  /** The last name first, as the list of people sorts. */
  readonly sortName: string
  readonly birth: YearOf | null
  readonly death: YearOf | null
  readonly birthText: string
  readonly deathText: string
  /** By year; the files without a place on the line are last. */
  readonly marks: readonly TimelineMark[]
}

export type TimelineSort = 'birth' | 'first-file' | 'name'

/** Which people and files a timeline shows. */
export interface TimelineScope {
  /** People with all files that they have a part in. */
  readonly people: readonly string[]
  /** Files that also bring in the people they credit. */
  readonly works?: readonly string[]
}

const text = (value: unknown): string => (value == null ? '' : String(value)).trim()
const first = (row: TimelineRow): number => row.marks[0]?.date?.year ?? Infinity

function markOf(work: Row, roles: readonly string[]): TimelineMark {
  const year = text(work.year)
  const day = text(work.published_date)
  const yearOnly = readYear(year)
  const published = readYear(day)
  const format = workFormat(work)
  const sameYear = yearOnly && published?.year === yearOnly.year
  return {
    workId: text(work.id),
    title: text(work.title),
    // The full date gives the exact age, but the Year field is what the citation shows.
    date: sameYear ? { ...published, uncertain: published.uncertain || yearOnly.uncertain } : yearOnly ?? published,
    dateText: year || day,
    docType: text(work.doc_type),
    status: text(work.status),
    stored: format !== 'none' && format !== 'paper',
    roles,
  }
}

const byYear = (a: TimelineMark, b: TimelineMark): number =>
  (a.date?.year ?? Infinity) - (b.date?.year ?? Infinity) || a.title.localeCompare(b.title)

/** A credit as "Mentioned" is about a person, not by them. */
function creditsOf(work: Row): Map<string, string[]> {
  const credits = new Map<string, string[]>()
  for (const credit of Array.isArray(work.linked_people) ? work.linked_people as Row[] : []) {
    const id = text(credit?.person_id)
    const role = text(credit?.role_type)
    if (id && role !== 'Mentioned') credits.set(id, [...(credits.get(id) ?? []), role])
  }
  return credits
}

/** The lists are read apart: a file can credit a person that the list of people does not have yet. The credit names them. */
function missingPeople(people: readonly Row[], marks: ReadonlyMap<string, readonly TimelineMark[]>, works: readonly Row[]): Row[] {
  const wanted = new Map([...marks].filter(([, own]) => own.length).map(([id]) => [id, null as Row | null]))
  for (const person of people) wanted.delete(text(person.id))
  if (!wanted.size) return []
  for (const work of works) {
    for (const credit of Array.isArray(work.linked_people) ? work.linked_people as Row[] : []) {
      const id = text(credit?.person_id)
      if (wanted.has(id)) wanted.set(id, credit)
    }
  }
  return [...wanted].map(([id, credit]) => ({ id, first_name: credit?.first_name, last_name: credit?.last_name }))
}

export function buildTimeline(scope: TimelineScope, people: readonly Row[], works: readonly Row[]): TimelineRow[] {
  const whole = new Set(scope.people)
  const named = new Set(scope.works ?? [])
  const marks = new Map<string, TimelineMark[]>(scope.people.map((id) => [id, []]))
  const alone: TimelineMark[] = []
  for (const work of works) {
    const credits = creditsOf(work)
    const ownFile = named.has(text(work.id))
    if (ownFile && !credits.size) alone.push(markOf(work, []))
    for (const [id, roles] of credits) {
      if (!ownFile && !whole.has(id)) continue
      const own = marks.get(id) ?? []
      own.push(markOf(work, roles))
      marks.set(id, own)
    }
  }
  const rows: TimelineRow[] = []
  for (const person of [...people, ...missingPeople(people, marks, works)]) {
    const own = marks.get(text(person.id))
    if (!own) continue
    const birthText = text(person.birth_date)
    const deathText = text(person.death_date)
    rows.push({
      personId: text(person.id),
      name: `${text(person.first_name)} ${text(person.last_name)}`.trim(),
      sortName: `${text(person.last_name)} ${text(person.first_name)}`.trim(),
      birth: readYear(birthText),
      death: readYear(deathText),
      birthText,
      deathText,
      marks: own.sort(byYear),
    })
  }
  if (alone.length) {
    rows.push({ personId: '', name: '', sortName: '', birth: null, death: null, birthText: '', deathText: '', marks: alone.sort(byYear) })
  }
  return rows
}

export function sortTimeline(rows: readonly TimelineRow[], sort: TimelineSort): TimelineRow[] {
  const start = (row: TimelineRow): number => (sort === 'birth' ? row.birth?.year ?? Infinity : first(row))
  const compare = (a: number, b: number): number => (a === b ? 0 : a - b)
  return [...rows].sort((a, b) => Number(!a.personId) - Number(!b.personId)
    || (sort === 'name' ? 0 : compare(start(a), start(b)) || compare(first(a), first(b))) || a.sortName.localeCompare(b.sortName))
}

/** Whether a row has something on the line. */
export function hasPlace(row: TimelineRow): boolean {
  return !!(row.birth || row.death || row.marks[0]?.date)
}

export interface Lifetime {
  readonly from: number
  readonly to: number
  readonly softStart: boolean
  readonly softEnd: boolean
}

/**
 * The bar of a person with a birth date. Without a date of death it ends soft
 * after the last file, and never after this year: PRKS does not say that
 * somebody is alive.
 */
export function lifetimeOf(row: TimelineRow, thisYear: number, tail: number): Lifetime | null {
  if (!row.birth) return null
  const from = row.birth.year
  const softStart = row.birth.uncertain
  if (row.death) return { from, to: Math.max(from, row.death.year), softStart, softEnd: row.death.uncertain }
  const last = row.marks.reduce((year, mark) => Math.max(year, mark.date?.year ?? year), from)
  return { from, to: Math.max(from, Math.min(last + tail, thisYear)), softStart, softEnd: true }
}

/** The first and last year that something is at, with a little room, and how long an open lifetime goes on after the last file. */
export function yearsOf(rows: readonly TimelineRow[], thisYear: number): { from: number; to: number; tail: number } | null {
  const years = rows.flatMap((row) => [row.birth, row.death, ...row.marks.map((mark) => mark.date)])
    .flatMap((date) => (date ? [date.year] : []))
  if (!years.length) return null
  // A library can hold more years than the arguments of one call allow.
  const from = years.reduce((a, b) => Math.min(a, b))
  const last = years.reduce((a, b) => Math.max(a, b))
  const tail = Math.max(4, Math.round((last - from) * 0.06))
  const to = rows.reduce((end, row) => Math.max(end, lifetimeOf(row, thisYear, tail)?.to ?? end), last)
  const room = Math.max(1, Math.ceil((to - from) * 0.04))
  return { from: from - room, to: to + room, tail }
}

export type Age = { readonly kind: 'age'; readonly years: number; readonly exact: boolean } | { readonly kind: 'after-death' }

export function ageAt(row: TimelineRow, mark: TimelineMark): Age | null {
  if (!mark.date) return null
  if (row.death && isAfter(mark.date, row.death)) return { kind: 'after-death' }
  // An uncertain year after the death can be before it: neither an age nor "after death" is known.
  if (row.death && mark.date.year > row.death.year && !isAfter(row.death, mark.date)) return null
  if (!row.birth) return null
  const { years, exact } = yearsBetween(row.birth, mark.date)
  return years > 0 ? { kind: 'age', years, exact } : null
}

/** One line for each mark, so that marks at almost the same place do not cover each other. */
export function lanesOf(places: readonly number[], width: number): number[] {
  const ends: number[] = []
  return places.map((place) => {
    const free = ends.findIndex((end) => end <= place)
    const lane = free < 0 ? ends.length : free
    ends[lane] = place + width
    return lane
  })
}
