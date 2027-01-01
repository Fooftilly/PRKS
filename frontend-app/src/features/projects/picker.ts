import { effectiveWorkBrowseRows } from '../../domain/effective-work-rows'
import { h, render } from 'vue'
import PickerChoices, { type ChoiceList } from './PickerChoices.vue'
import { t } from '../../i18n'
import { workCardYearPlain, workCreditName } from '../../components/work-card'
import { verdictLabelFor } from '../arguments/verdicts'
import { nameFilterKey, nameMatches, nameRank, spelledFirst } from '../name-filter'
import type { LinkTarget, LinkTargetType, ProjectDetail } from '../../api/projects'
import { chapterOf, excerpt, pageReference, type PassageRow } from '../passages/model'
import { readWorkPassages } from '../passages/records'
import { targetTypeLabel } from './view'

export type PassagePlace = NonNullable<LinkTarget['passage']>

export interface PickerItem {
  id: string
  label: string
  kind: string
  /** What tells it from another record with the same name. */
  detail: string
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

function item(type: LinkTargetType, id: string, label: string, detail = '', extra = ''): PickerItem {
  return { id, label: label || id, kind: targetTypeLabel(type), detail, pickType: type, haystack: `${label} ${detail} ${extra} ${id}` }
}

function joined(parts: readonly string[]): string {
  return parts.filter(Boolean).join(' · ')
}

/** The first Position or Argument that it answers, with the verdict. */
function argumentDetail(row: Row): string {
  const target = rows(row.targets)[0]
  return target ? joined([verdictLabelFor(text(target.verdict_id), text(target.verdict_label)), text(target.name)]) : ''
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
    if (id) out.push(item('work', id, text(row.title), joined([workCreditName(row), workCardYearPlain(row)])))
  }
  for (const row of rows(catalogs.persons)) {
    const id = text(row.id)
    if (id) out.push(item('person', id, personName(row), window.personLifespanDisplay?.(row) ?? '', text(row.aliases)))
  }
  for (const row of rows(catalogs.concepts)) {
    const id = text(row.id)
    const aliases = Array.isArray(row.aliases) ? row.aliases.filter((a) => typeof a === 'string').join(', ') : ''
    if (id) out.push(item('concept', id, text(row.name), aliases))
  }
  for (const row of rows(catalogs.positions)) {
    const id = text(row.id)
    if (id) out.push(item('position', id, text(row.name), excerpt(text(row.description), 80)))
  }
  for (const row of rows(catalogs.arguments)) {
    const id = text(row.id)
    if (id) {
      out.push({
        ...item('argument', id, text(row.name), argumentDetail(row)),
        kind: t(row.kind === 'stance' ? 'work.notes.stance' : 'work.notes.argument'),
      })
    }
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
    page_label_start: row.page_label_start, page_label_end: row.page_label_end, chapter: chapterOf(row),
  }
}

/** The label a link to the Passage shows: its title, else the start of its quote. */
export function passageLabel(row: Pick<PassageRow, 'title' | 'quote'>): string {
  return row.title || excerpt(row.quote, 80)
}

export function workPassageItems(workTitle: string, passages: readonly PassageRow[]): PickerItem[] {
  return passages.map((row) => ({
    ...item('passage', row.id, passageLabel(row), passageLabel(row) === row.quote ? '' : row.quote, `${row.quote} ${row.page_label_start} ${chapterOf(row) ?? ''}`),
    kind: pageReference(row),
    passage: passagePlace(row, workTitle),
  }))
}

/** The choice "Passages" of a Work row in the picker. `shown` false: the page that asked is gone. */
export function workPassageChoices<T extends { id: string; label: string; pickType: string }>(options: {
  /** What a button on a Passage does, in words. */
  action: string
  context?: string
  shown: () => boolean
  picked: (work: T, passage: PickerItem) => T
}) {
  return {
    type: 'work',
    label: t('projects.choosePassage'),
    context: options.context,
    async load(work: T, select: (item: T) => void): Promise<ChoiceList> {
      const passages = await readWorkPassages(work.id)
      if (!options.shown() || !passages.queueRead || (passages.unread && !passages.rows.length)) {
        throw new Error('Passages unavailable')
      }
      // A pending capture can be linked even when its server list is unavailable.
      const rows = workPassageItems(work.label, passages.rows).map((item) => ({
        label: [item.label, item.kind].filter(Boolean).join(' · '),
        detail: item.passage?.quote === item.label ? undefined : item.passage?.quote,
        actions: [{ label: options.action, select: () => select(options.picked(work, item)) }],
      }))
      return { rows, notice: passages.unread ? t('passages.unread') : undefined }
    },
  }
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

/** The files that the picker lists. Null when they did not come. */
export async function loadPickerFiles(): Promise<readonly unknown[] | null> {
  const read = window.prksOfflineWorksBrowseFetch as (() => Promise<{ value?: unknown } | null>) | undefined
  const rows = (await read?.().catch(() => null))?.value
  return Array.isArray(rows) ? effectiveWorkBrowseRows(rows) : null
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

export const itemKey = ({ pickType, id }: Pick<PickerItem, 'pickType' | 'id'>): string => `${pickType}:${id}`

/** The items with a match, the closest names first. */
export function matchingItems(items: readonly PickerItem[], query: string): readonly PickerItem[] {
  const needle = query.trim() && nameFilterKey(query)
  if (!needle) return items
  const ranks = new Map<PickerItem, number>()
  for (const entry of items) {
    if (nameMatches(entry.haystack, needle)) ranks.set(entry, nameRank(nameFilterKey(entry.label), needle))
  }
  return spelledFirst([...ranks.keys()].sort((a, b) => ranks.get(a)! - ranks.get(b)!), query, (entry) => entry.label)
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
