import { computed, reactive, type ComputedRef, type Ref } from 'vue'
import { creators } from '../domain/people-roles'
import { workCardId, workCardYearPlain, type PrksWorkCardWork } from './work-card'

/** `match` is the order of the server: the best search result first. */
export type WorkSortField = 'match' | 'title' | 'author' | 'year' | 'added' | 'opened'

export interface WorkSort {
  readonly field: WorkSortField
  readonly descending: boolean
}

/** The kinds of file lists. All folders are one kind, so a choice there holds for every folder. */
export type WorkSortList = 'folder' | 'added' | 'recent' | 'type' | 'progress' | 'search' | 'savedView' | 'person'

const FIELDS: readonly WorkSortField[] = ['title', 'author', 'year', 'added', 'opened']
const NEWEST_FIRST: ReadonlySet<WorkSortField> = new Set(['year', 'added', 'opened'])
const DEFAULTS: Readonly<Partial<Record<WorkSortList, WorkSortField>>> = {
  added: 'added',
  recent: 'opened',
  search: 'match',
  savedView: 'match',
}
const STORAGE_KEY = 'prks.ui.workSort'

export function workSortFields(list: WorkSortList): readonly WorkSortField[] {
  return DEFAULTS[list] === 'match' ? ['match', ...FIELDS] : FIELDS
}

/** The usual direction of a field: names from A, dates from the newest. */
export function usualSort(field: WorkSortField): WorkSort {
  return { field, descending: NEWEST_FIRST.has(field) }
}

function readStored(): Partial<Record<WorkSortList, WorkSort>> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    return stored && typeof stored === 'object' ? stored : {}
  } catch {
    return {}
  }
}

// Shared by the panes of this page, like the choice between Cards and List.
const chosen = reactive<Partial<Record<WorkSortList, WorkSort>>>(readStored())

export function workSort(list: WorkSortList): WorkSort {
  const stored = chosen[list]
  if (stored && workSortFields(list).includes(stored.field)) return stored
  return usualSort(DEFAULTS[list] ?? 'title')
}

export function setWorkSort(list: WorkSortList, sort: WorkSort): void {
  chosen[list] = { field: sort.field, descending: sort.descending }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(chosen))
  } catch {
    // The choice then holds until the page closes.
  }
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function firstAuthor(work: PrksWorkCardWork): string {
  const people = Array.isArray(work.linked_people) ? (work.linked_people as Record<string, unknown>[]) : []
  const author = creators(people, (person) => person?.role_type)[0]
  return text(`${text(author?.last_name)} ${text(author?.first_name)}`) || text(author?.display_name) || text(work.primary_author) || text(work.author_text)
}

function sortText(work: PrksWorkCardWork, field: WorkSortField): string {
  switch (field) {
    case 'author': return firstAuthor(work)
    case 'year': return workCardYearPlain(work)
    case 'added': return text(work.created_at)
    case 'opened': return text(work.last_opened_at)
    default: return text(work.title)
  }
}

/** A copy of `rows` in the chosen order. Rows without the value come last in both directions. */
export function sortWorks<Row>(
  rows: readonly Row[],
  sort: WorkSort,
  workOf: (row: Row) => PrksWorkCardWork = (row) => row as PrksWorkCardWork,
): readonly Row[] {
  if (sort.field === 'match') return rows
  const direction = sort.descending ? -1 : 1
  return rows
    .map((row) => {
      const work = workOf(row)
      return { row, key: sortText(work, sort.field), title: text(work.title), id: workCardId(work) }
    })
    .sort((a, b) => {
      if (!a.key !== !b.key) return a.key ? -1 : 1
      return direction * window.prksCompareNames(a.key, b.key)
        // The server orders equal times by id alone.
        || (sort.field === 'added' || sort.field === 'opened' ? 0 : window.prksCompareNames(a.title, b.title))
        || Number(a.id > b.id) - Number(a.id < b.id)
    })
    .map((entry) => entry.row)
}

export function useWorkSort<Row>(
  list: WorkSortList,
  rows: Readonly<Ref<readonly Row[]>>,
  workOf?: (row: Row) => PrksWorkCardWork,
): ComputedRef<readonly Row[]> {
  return computed(() => sortWorks(rows.value, workSort(list), workOf))
}
