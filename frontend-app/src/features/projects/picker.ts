import { t } from '../../i18n'
import type { LinkTargetType, ProjectDetail } from '../../api/projects'
import { targetTypeLabel } from './view'

export interface PickerItem {
  id: string
  label: string
  kind: string
  pickType: LinkTargetType
  haystack: string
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
  for (const question of project.questions) {
    if (question.id !== exceptQuestionId) out.push(item('question', question.id, question.statement))
  }
  return out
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
  const [works, persons, concepts, positions, args] = await Promise.all([
    settled(held(w.prksOfflineWorksBrowseFetch)),
    settled(held(w.prksOfflinePeopleFetch)),
    settled(typeof w.fetchConcepts === 'function' ? (w.fetchConcepts as () => Promise<unknown>) : undefined),
    settled(w.fetchPositions ? () => w.fetchPositions!() : undefined),
    settled(w.fetchArguments ? () => w.fetchArguments!() : undefined),
  ])
  return { works, persons, concepts, positions, arguments: args }
}

/** Opens the shared research picker; resolves with the pick, or null on close. */
export function pickRecord(
  title: string,
  items: readonly PickerItem[],
): Promise<{ type: LinkTargetType; id: string; label: string } | null> {
  const open = window.prksOpenResearchPicker
  if (typeof open !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    open({
      title,
      items: () => [...items],
      onPick: (id, pickType) => {
        const chosen = items.find((entry) => entry.id === id && (!pickType || entry.pickType === pickType))
        resolve(chosen ? { type: chosen.pickType, id: chosen.id, label: chosen.label } : null)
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
