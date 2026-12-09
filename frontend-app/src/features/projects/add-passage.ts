import { t } from '../../i18n'
import type { ProjectSummary } from '../../api/projects'
import type { PassageRow } from '../passages/model'
import { passageLabel, passagePlace, pickRecord } from './picker'
import { ProjectCatalogUnavailable, projectRecords, projectWrite, type ProjectRecords } from './records'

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
 * capture and a link of the Project to it. The link waits for the capture.
 * `none`: no Research Project is known on this device. Once `shown` is
 * false, the reader is gone: no picker opens and nothing is saved.
 */
export async function addPassageToProject(
  capture: ReaderCapture,
  workTitle: string,
  records: ProjectRecords = projectRecords(),
  shown: () => boolean = () => true,
): Promise<'linked' | 'cancelled' | 'none'> {
  let projects: ProjectSummary[]
  try {
    projects = await records.list()
  } catch (error) {
    if (!(error instanceof ProjectCatalogUnavailable)) throw error
    projects = error.known
  }
  if (!shown()) return 'cancelled'
  if (!projects.length) return 'none'
  const items = projects.map((project) => ({
    id: project.id, label: project.title, kind: '', pickType: 'project', haystack: project.title,
  }))
  const picked = await pickRecord(t('projects.addPassage.pick'), items)
  if (!picked || !shown()) return 'cancelled'
  if (!window.prksCreatePassageDurably) throw new Error(t('projects.error.save'))
  const made = await window.prksCreatePassageDurably(capture)
  const row: PassageRow = {
    id: made.entity_id, work_id: capture.work_id, asset_id: capture.asset_id, source_sha256: null, source_state: 'current',
    page_index_start: capture.page_index_start, page_index_end: capture.page_index_end,
    page_label_start: capture.page_label_start ?? '', page_label_end: capture.page_label_end ?? '',
    quote: capture.quote, capture_method: '', title: capture.title ?? '', revision: 0,
  }
  await projectWrite((store) =>
    store.createProjectLink(
      picked.id,
      { target: { type: 'passage', id: made.entity_id }, question_id: null, role: 'related' },
      { label: passageLabel(row), passage: passagePlace(row, workTitle) },
    ),
  )
  return 'linked'
}
