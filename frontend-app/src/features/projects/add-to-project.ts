import { t } from '../../i18n'
import { linkRoleLabel } from './view'
import { LINK_ROLES, type LinkRole, type ProjectSummary } from '../../api/projects'
import type { PassageRow } from '../passages/model'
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
    quote: capture.quote, capture_method: '', title: capture.title ?? '', revision: 0,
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

/** "Add to a project" for a file: asks for a Research Project, or a question of it, then queues the link. `shown`: the page of the file is still in front. */
export async function addWorkToProject(
  work: { readonly id: string; readonly title: string },
  records: ProjectRecords = projectRecords(),
  shown: () => boolean = () => true,
): Promise<{ readonly project: string; readonly held: boolean } | 'cancelled' | 'none' | 'unavailable'> {
  const picked = await pickProjectPlace(t('projects.addWork.pick'), work.title, records, shown)
  if (typeof picked === 'string') return picked
  // Without the Project's detail the server still refuses a second equal link.
  const detail = await readEffectiveProject(picked.id).catch(() => null)
  const held = !!detail?.links.some((link) => link.target.type === 'work' && link.target.id === work.id &&
    link.question_id === picked.questionId && link.role === picked.role && link.locator === '')
  if (!held) {
    await projectWrite((store) => store.createProjectLink(
      picked.id,
      { target: { type: 'work', id: work.id }, question_id: picked.questionId, role: picked.role },
      { label: work.title },
    ))
  }
  return { project: picked.label, held }
}

interface ProjectPlace {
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
  const items = projects.map((project) => ({
    id: project.id, label: project.title, kind: t('projects.wholeProject'), pickType: 'project', haystack: project.title,
    look: lookOf(project),
    questionId: null as string | null, role: 'related' as LinkRole,
  }))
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
  return picked && shown() ? picked : 'cancelled'
}
