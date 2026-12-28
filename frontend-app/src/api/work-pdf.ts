/**
 * The file of a Work: its first PDF, another one in its place, and a readable copy of a damaged one.
 * A write waits for the writes before it, such as an export of the reader.
 */
import { t, type LiveText } from '../i18n'
import { requestFailureText } from './failure-text'
import { PrksApiError, prksApiRequest, prksCoordinatedMutation } from './http'
import { PROCESSING_ITEMS_PATH } from './processing-items'

function pdfPath(workId: string, tail = ''): string {
  return `/api/works/${encodeURIComponent(workId)}/pdf${tail}`
}

function pdfBody(file: Blob): Blob {
  return file.type === 'application/pdf' ? file : new Blob([file], { type: 'application/pdf' })
}

/** The content URL of the PDF that the Work holds now, or ''. */
export async function readWorkPdf(workId: string): Promise<string> {
  const work = await prksApiRequest(`/api/works/${encodeURIComponent(workId)}`)
  const path = (work as { file_path?: unknown } | null)?.file_path
  return typeof path === 'string' ? path : ''
}

/** Give a Work without a file its first PDF. A Work that has one keeps it. */
export async function addWorkPdf(workId: string, file: Blob): Promise<void> {
  await prksCoordinatedMutation(pdfPath(workId), { body: pdfBody(file), query: { first: 'true' } })
}

/** Show this PDF in place of the one at the content URL `present`. Another one stays. */
export async function replaceWorkPdf(workId: string, file: Blob, present: string): Promise<void> {
  await prksCoordinatedMutation(pdfPath(workId), { body: pdfBody(file), query: { replaces: present } })
}

/** Give a Work without a file the PDF of an item in Files for Processing, which leaves the queue: only at the `revision` a person saw. */
export async function addQueuedPdf(workId: string, itemId: string, revision: number): Promise<void> {
  await prksApiRequest(`${PROCESSING_ITEMS_PATH}/${encodeURIComponent(itemId)}/import`, {
    method: 'POST',
    body: JSON.stringify({ work_id: workId, revision }),
  })
}

/** Show a readable copy of the damaged PDF at the content URL `present`. Answers how many pages the copy holds. */
export async function repairWorkPdf(workId: string, present: string): Promise<number> {
  const answer = await prksCoordinatedMutation(pdfPath(workId, '/repair'), { body: JSON.stringify({ file_path: present }) })
  const pages = (answer as { pages?: unknown } | null)?.pages
  if (typeof pages !== 'number') throw new PrksApiError(t('common.unreadableAnswer'), 200, 'invalid_response')
  return pages
}

const REFUSALS: Record<string, LiveText> = {
  PDF_NOT_A_PDF: () => t('work.pdfFile.notAPdf'),
  PDF_UPLOAD_TOO_LARGE: () => t('work.pdfFile.tooLarge'),
  MALWARE_DETECTED: () => t('work.pdfFile.malware'),
  WORK_HAS_FILE: () => t('work.pdfFile.hasFile'),
  PROCESSING_ITEM_IMPORTED: () => t('work.pdfFile.itemGone'),
  REVISION_CONFLICT: () => t('work.pdfFile.itemChanged'),
  PDF_NOT_REPAIRABLE: () => t('work.pdfFile.notRepairable'),
  ANNOTATION_DOCUMENT_REPLACED: () => t('work.pdfFile.changedElsewhere'),
}

/** Whether PRKS said no, so that it stored nothing. After any other failure the change may be stored. */
export function workPdfRefused(error: unknown): boolean {
  return error instanceof PrksApiError && (error.status === 0 || (error.status >= 400 && error.status < 500))
}

/** Whether PRKS refused because the Work holds another file than the page shows. */
export function workPdfIsAnother(error: unknown): boolean {
  return error instanceof PrksApiError && (error.code === 'WORK_HAS_FILE' || error.code === 'ANNOTATION_DOCUMENT_REPLACED')
}

/** What a refused change of the file says. The Work keeps what it had. */
export function workPdfFailure(error: unknown): LiveText {
  const known = error instanceof PrksApiError && error.code ? REFUSALS[error.code] : undefined
  return known ?? requestFailureText(error, () => t('work.pdfFile.noAnswer'))
}
