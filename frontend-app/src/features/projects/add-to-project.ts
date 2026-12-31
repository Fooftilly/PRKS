import { t } from '../../i18n'
import { linkRoleLabel } from './view'
import { LINK_ROLES, type LinkRole, type ProjectSummary } from '../../api/projects'
import type { PassageRow } from '../passages/model'
import type { ChangeStep } from '../undo/families'
import { passageLabel, passagePlace, pickRecord } from './picker'
import { lookOf } from '../looks/looks'
import { readEffectiveProject, ProjectCatalogUnavailable, projectRecords, projectWrite, type ProjectRecords } from './records'

const ROLE_ICONS = {
  related: 'link',
  supports: 'thumbs-up',
  contrary: 'thumbs-down',
  answer: 'reply',
} satisfies Record<LinkRole, string>

/** A capture of the reader, as `prksPassageCaptureFromSelection` gives it. */
export interface ReaderCapture {
  work_id: string
  asset_id: string
  quote: string
  title?: string
  page_index_start: number
  page_index_end: number
  page_label_start?: string
  page_label_end?: string
  capture_method?: string
  capture_detail?: Readonly<Record<string, unknown>>
}

/**
 * "Add to Project" in the reader: asks for a Research Project, then queues the
 * capture and a link of the Project to it in one write. The link waits for the capture.
 * `none`: the Library has no Research Project. `unavailable`: the list could
 * not be read and this device knows no Project. Once `shown` is
 * false, the reader is gone: no picker opens and nothing is saved.
 */
export async function addPassageToProject(
  capture: ReaderCapture,
  workTitle: string,
  records: ProjectRecords = projectRecords(),
  shown: () => boolean = () => true,
): Promise<'linked' | 'cancelled' | 'none' | 'unavailable'> {
  const picked = await pickProjectPlace(t('projects.addPassage.pick'), capture.quote, records, shown)
  if (typeof picked === 'string') return picked
  const row: PassageRow = {
    id: '', work_id: capture.work_id, asset_id: capture.asset_id, source_sha256: null, source_state: 'current',
    page_index_start: capture.page_index_start, page_index_end: capture.page_index_end,
    page_label_start: capture.page_label_start ?? '', page_label_end: capture.page_label_end ?? '',
    quote: capture.quote, capture_method: capture.capture_method ?? '', capture_detail: capture.capture_detail, title: capture.title ?? '', revision: 0,
  }
  // One write: a refused link must not leave the capture behind, nor a reload the link.
  await projectWrite((store) =>
    store.createPassageWithProjectLink(
      capture,
      picked.id,
      { question_id: picked.questionId, role: picked.role },
      { label: passageLabel(row), passage: passagePlace(row, workTitle) },
    ),
  )
  return 'linked'
}

export interface LinkedWork {
  readonly id: string
  readonly title: string
}

/** "Add to a project" for a file: asks for a Research Project, or a question of it, then queues the link. `shown`: the page of the file is still in front. */
export async function addWorkToProject(
  work: LinkedWork,
  records: ProjectRecords = projectRecords(),
  shown: () => boolean = () => true,
): Promise<{ readonly project: string; readonly steps: readonly ChangeStep[] } | 'cancelled' | 'none' | 'unavailable'> {
  const picked = await pickProjectPlace(t('projects.addWork.pick'), work.title, records, shown)
  if (typeof picked === 'string') return picked
  return { project: picked.label, steps: await linkWorks(picked, [work]) }
}

/** Queues one link for each file that is not there yet, and answers what Undo needs to take them back. */
export async function linkWorks(place: ProjectPlace, works: readonly LinkedWork[]): Promise<ChangeStep[]> {
  // Without the Project's detail the server still refuses a second equal link.
  const detail = await readEffectiveProject(place.id).catch(() => null)
  const held = new Set(detail?.links.filter((link) => link.target.type === 'work' && link.locator === '' &&
    link.question_id === place.questionId && link.role === place.role).map((link) => link.target.id))
  const missing = works.filter(({ id }) => !held.has(id))
  if (!missing.length) return []
  const made = await projectWrite((store) => store.createProjectLinks(place.id, missing.map(({ id, title }) => ({
    link: { target: { type: 'work', id }, question_id: place.questionId, role: place.role },
    context: { label: title },
  }))))
  const titles = new Map(missing.map(({ id, title }) => [id, title]))
  return made.map((op) => ({
    kind: 'link', id: op.entity_id, part: place.id, before: false, after: true, saved: op,
    context: titles.get((op.payload?.target as { id: string }).id),
  }))
}

export interface ProjectPlace {
  readonly id: string
  readonly label: string
  readonly questionId: string | null
  readonly role: LinkRole
}

async function pickProjectPlace(
  title: string, context: string, records: ProjectRecords, shown: () => boolean,
): Promise<ProjectPlace | 'cancelled' | 'none' | 'unavailable'> {
  let projects: ProjectSummary[]
  try {
    projects = await records.list()
  } catch (error) {
    if (!(error instanceof ProjectCatalogUnavailable)) throw error
    if (!shown()) return 'cancelled'
    if (!error.known.length) return 'unavailable'
    projects = error.known
  }
  if (!shown()) return 'cancelled'
  if (!projects.length) return 'none'
  return await pickPlace(title, context, projects, [], shown) ?? 'cancelled'
}

export interface PickedPlace extends ProjectPlace {
  /** 'project', or the type of one of `others`. */
  readonly pickType: string
}

/** One list of the Projects with their questions, and of `others`. Null: the user closed it. */
export async function pickPlace(
  title: string, context: string, projects: readonly ProjectSummary[],
  others: readonly { readonly id: string; readonly label: string; readonly kind: string; readonly pickType: string }[],
  shown: () => boolean = () => true,
): Promise<PickedPlace | null> {
  const whole = { questionId: null as string | null, role: 'related' as LinkRole }
  const items = [
    ...projects.map((project) => ({
      id: project.id, label: project.title, kind: t('projects.wholeProject'), pickType: 'project', haystack: project.title, look: lookOf(project), ...whole,
    })),
    ...others.map((other) => ({ ...other, haystack: other.label, ...whole })),
  ]
  const picked = await pickRecord(title, items, {
    type: 'project',
    label: t('projects.chooseQuestion'),
    context,
    async load(parent, select) {
      const detail = await readEffectiveProject(parent.id)
      if (!detail || !shown()) throw new Error('Project unavailable')
      const rows = detail.questions.map((question) => ({
        label: question.statement,
        actions: LINK_ROLES.map((role) => ({
          label: linkRoleLabel(role),
          icon: ROLE_ICONS[role],
          select: () => select({ ...parent, questionId: question.id, role }),
        })),
      }))
      return { rows }
    },
  })
  return picked && shown() ? picked : null
}
