import { effectiveWorkBrowseRows } from '../../domain/effective-work-rows'
import { h, render } from 'vue'
import PickerChoices, { type ChoiceList } from './PickerChoices.vue'
import { t } from '../../i18n'
import type { LinkTarget, LinkTargetType, ProjectDetail } from '../../api/projects'
import { excerpt, pageReference, type PassageRow } from '../passages/model'
import { targetTypeLabel } from './view'

export type PassagePlace = NonNullable<LinkTarget['passage']>

export interface PickerItem {
  id: string
  label: string
  kind: string
  pickType: LinkTargetType
  haystack: string
  /** The place a Passage item names, shown on the link until the server answers. */
  passage?: PassagePlace
}

type Row = Record<string, unknown>

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter((row): row is Row => !!row && typeof row === 'object') : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function item(type: LinkTargetType, id: string, label: string, extra = ''): PickerItem {
  return { id, label: label || id, kind: targetTypeLabel(type), pickType: type, haystack: `${label} ${extra} ${id}` }
}

function personName(row: Row): string {
  return [text(row.first_name), text(row.last_name)].filter(Boolean).join(' ')
}

export interface PickerCatalogs {
  works: unknown
  persons: unknown
  concepts: unknown
  positions: unknown
  arguments: unknown
  notes: unknown
}

/**
 * Every record a Project link can reference, in one list for the research
 * picker. `project` adds its own questions, except `exceptQuestionId`.
 */
export function projectPickerItems(
  catalogs: PickerCatalogs,
  project: Pick<ProjectDetail, 'questions'>,
  exceptQuestionId: string | null,
): PickerItem[] {
  const out: PickerItem[] = []
  for (const row of rows(catalogs.works)) {
    const id = text(row.id)
    if (id) out.push(item('work', id, text(row.title)))
  }
  for (const row of rows(catalogs.persons)) {
    const id = text(row.id)
    if (id) out.push(item('person', id, personName(row), text(row.aliases)))
  }
  for (const row of rows(catalogs.concepts)) {
    const id = text(row.id)
    const aliases = Array.isArray(row.aliases) ? row.aliases.filter((a) => typeof a === 'string').join(' ') : ''
    if (id) out.push(item('concept', id, text(row.name), aliases))
  }
  for (const row of rows(catalogs.positions)) {
    const id = text(row.id)
    if (id) out.push(item('position', id, text(row.name)))
  }
  for (const row of rows(catalogs.arguments)) {
    const id = text(row.id)
    if (id) out.push(item('argument', id, text(row.name)))
  }
  for (const row of rows(catalogs.notes)) {
    const id = text(row.id)
    if (id) out.push(item('note', id, text(row.title)))
  }
  for (const question of project.questions) {
    if (question.id !== exceptQuestionId) out.push(item('question', question.id, question.statement))
  }
  return out
}

/** The place of a Passage, as a link to it shows it. */
export function passagePlace(row: PassageRow, workTitle: string): PassagePlace {
  return {
    title: row.title, quote: row.quote, work_id: row.work_id ?? '', work_title: workTitle, asset_id: row.asset_id,
    // Unknown until the server answers: the Work may open another file.
    asset_primary: false,
    asset_state: row.asset_state === 'trashed' ? 'trashed' : 'active', source_sha256: row.source_sha256 ?? null,
    source_state: row.source_state === 'replaced' ? 'replaced' : 'current',
    page_index_start: row.page_index_start, page_index_end: row.page_index_end,
    page_label_start: row.page_label_start, page_label_end: row.page_label_end,
  }
}

/** The label a link to the Passage shows: its title, else the start of its quote. */
export function passageLabel(row: Pick<PassageRow, 'title' | 'quote'>): string {
  return row.title || excerpt(row.quote, 80)
}

export function workPassageItems(workTitle: string, passages: readonly PassageRow[]): PickerItem[] {
  return passages.map((row) => ({
    ...item('passage', row.id, passageLabel(row), `${row.quote} ${row.page_label_start}`),
    kind: pageReference(row),
    passage: passagePlace(row, workTitle),
  }))
}

async function settled(read: (() => Promise<unknown>) | undefined): Promise<unknown> {
  if (typeof read !== 'function') return []
  try {
    return await read()
  } catch {
    return []
  }
}

/** The rows of a classic read that answers from the server, or from this device when it cannot reach it. */
function held(read: unknown): (() => Promise<unknown>) | undefined {
  if (typeof read !== 'function') return undefined
  return async () => ((await (read as () => Promise<{ value?: unknown } | null>)())?.value ?? [])
}

/** The classic catalogs the picker lists. A catalog that fails to load lists nothing. */
export async function loadPickerCatalogs(): Promise<PickerCatalogs> {
  const w = window
  const [works, persons, concepts, positions, args, notes] = await Promise.all([
    settled(held(w.prksOfflineWorksBrowseFetch)).then((rows) => (Array.isArray(rows) ? effectiveWorkBrowseRows(rows) : rows)),
    settled(held(w.prksOfflinePeopleFetch)),
    settled(typeof w.fetchConcepts === 'function' ? (w.fetchConcepts as () => Promise<unknown>) : undefined),
    settled(w.fetchPositions ? () => w.fetchPositions!() : undefined),
    settled(w.fetchArguments ? () => w.fetchArguments!() : undefined),
    settled(w.prksNoteRecords ? () => w.prksNoteRecords!.list() : undefined),
  ])
  return { works, persons, concepts, positions, arguments: args, notes }
}

/** Opens the shared research picker; resolves with the pick, or null on close. */
export function pickRecord<T extends { id: string; label: string; kind: string; pickType: string; haystack: string }>(
  title: string,
  items: readonly T[],
  choices?: {
    type: string
    label: string
    context?: string
    load: (parent: T, select: (item: T) => void) => Promise<ChoiceList>
  },
): Promise<T | null> {
  const open = window.prksOpenResearchPicker
  if (typeof open !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    open({
      title,
      items: () => [...items],
      context: choices?.context,
      mountChoices(host, id, type, close) {
        if (!choices || choices.type !== type) return
        const parent = items.find((entry) => entry.id === id && entry.pickType === type)
        if (!parent) return
        render(h(PickerChoices, {
          label: choices.label,
          parent: parent.label,
          load: () => choices.load(parent, (choice) => {
            resolve(choice)
            close()
          }),
        }), host)
        return () => render(null, host)
      },
      onPick: (id, pickType) => {
        const chosen = items.find((entry) => entry.id === id && (!pickType || entry.pickType === pickType))
        resolve(chosen ?? null)
      },
      onClose: () => resolve(null),
    })
  })
}

export function pickerTitle(role: 'related' | 'supports' | 'contrary' | 'answer'): string {
  if (role === 'supports') return t('projects.link.pickSupporting')
  if (role === 'contrary') return t('projects.link.pickContrary')
  if (role === 'answer') return t('projects.link.pickAnswer')
  return t('projects.link.pickRelated')
}
