/**
 * Typed client for a Work's PDF page labels
 * (`GET` and `PUT /api/works/:id/page-labels`).
 *
 * Reading and saving need a connection to PRKS. A save carries the revision
 * and the document version it was read at; the server refuses a mapping
 * that changed since, or a PDF that was replaced (`PAGE_LABELS_STALE`).
 */
import { PrksApiError, prksApiRequest, prksCoordinatedMutation } from './http'

export const STYLES = ['decimal', 'roman_lower', 'roman_upper', 'alpha_lower', 'alpha_upper', 'none'] as const
export type PageLabelStyle = (typeof STYLES)[number]

/** One numbering rule: it labels its page and every later page up to the next range. */
export interface PageLabelRange {
  /** The range's first page, by position in the file, from 0. */
  page_index: number
  style: PageLabelStyle
  prefix: string
  first_number: number
}

export interface PageLabelsState {
  work_id: string
  /** Null when the file cannot be read as a PDF. */
  page_count: number | null
  revision: number
  /** Names the uploaded file; a save sends it back. */
  document_version: string
  source: 'custom' | 'pdf' | 'none'
  ranges: PageLabelRange[]
  native_ranges: PageLabelRange[]
  write_to_pdf: boolean
  pdf_current: boolean
}

const ERROR = 'PRKS answered the page labels in an unexpected shape.'

function invalid(): PrksApiError {
  return new PrksApiError(ERROR, 200, 'invalid_response')
}

function whole(value: unknown, least: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < least) throw invalid()
  return value
}

function range(value: unknown): PageLabelRange {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const row = value as Record<string, unknown>
  if (typeof row.prefix !== 'string' || !STYLES.includes(row.style as PageLabelStyle)) throw invalid()
  return {
    page_index: whole(row.page_index, 0),
    style: row.style as PageLabelStyle,
    prefix: row.prefix,
    first_number: whole(row.first_number, 1),
  }
}

function ranges(value: unknown): PageLabelRange[] {
  if (!Array.isArray(value)) throw invalid()
  return value.map(range)
}

export function parsePageLabels(payload: unknown): PageLabelsState {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) throw invalid()
  const body = payload as Record<string, unknown>
  const source = body.source
  if (typeof body.work_id !== 'string' || (source !== 'custom' && source !== 'pdf' && source !== 'none')
    || typeof body.document_version !== 'string' || typeof body.write_to_pdf !== 'boolean'
    || typeof body.pdf_current !== 'boolean') throw invalid()
  return {
    work_id: body.work_id,
    page_count: body.page_count == null ? null : whole(body.page_count, 0),
    revision: whole(body.revision, 0),
    document_version: body.document_version,
    source,
    ranges: ranges(body.ranges),
    native_ranges: ranges(body.native_ranges),
    write_to_pdf: body.write_to_pdf,
    pdf_current: body.pdf_current,
  }
}

function path(workId: string): string {
  return `/api/works/${encodeURIComponent(workId)}/page-labels`
}

export async function readPageLabels(workId: string, signal?: AbortSignal): Promise<PageLabelsState> {
  return parsePageLabels(await prksApiRequest(path(workId), { signal }))
}

/** `ranges: null` goes back to the labels of the uploaded file. */
export async function savePageLabels(
  workId: string,
  save: {
    base_revision: number
    base_document_version: string
    ranges: PageLabelRange[] | null
    write_to_pdf: boolean
  },
): Promise<PageLabelsState> {
  return parsePageLabels(await prksCoordinatedMutation(path(workId), { method: 'PUT', body: JSON.stringify(save) }))
}
