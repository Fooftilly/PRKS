/** The PDF a user takes away: `GET /api/works/:id/pdf-copy` and `/pdf-original`, and what the copy will say. */
import { PrksApiError, prksApiDownload, prksApiRequest } from './http'

export interface PdfDetails {
  readonly title: string
  readonly authors: string
  readonly date: string
  readonly journal: string
  readonly volume: string
  readonly issue: string
  readonly pages: string
  readonly doi: string
  readonly publisher: string
  readonly abstract: string
  readonly tags: readonly string[]
  /** Some highlights in PRKS are not in the stored file. */
  readonly highlightsBehind: boolean
}

export interface DownloadedFile {
  readonly blob: Blob
  readonly name: string
}

function record(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PrksApiError('PRKS answered the file in an unexpected shape.', 200, 'invalid_response')
  }
  return value as Record<string, unknown>
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : [])

/** `materialization` also names highlights that a finished write had to leave out of the file. */
export function parsePdfDetails(payload: unknown, materialization: unknown): PdfDetails {
  const work = record(payload)
  const { stale, pdf_missing_annotation_ids: missing } = record(materialization)
  const authors = list(work.roles).filter((role) => role.role_type === 'Author')
    .map((role) => text(role.credit_name) || [text(role.first_name), text(role.last_name)].filter(Boolean).join(' ')).filter(Boolean)
  return {
    title: text(work.title),
    authors: authors.join('; ') || text(work.author_text),
    date: text(work.published_date) || text(work.year),
    journal: text(work.journal), volume: text(work.volume), issue: text(work.issue), pages: text(work.pages),
    doi: text(work.doi), publisher: text(work.publisher), abstract: text(work.abstract),
    tags: list(work.tags).map((tag) => text(tag.name)).filter(Boolean),
    highlightsBehind: stale === true || (Array.isArray(missing) && missing.length > 0),
  }
}

const path = (workId: string, end = ''): string => `/api/works/${encodeURIComponent(workId)}${end}`

export async function fetchPdfDetails(workId: string, signal?: AbortSignal): Promise<PdfDetails> {
  const [work, materialization] = await Promise.all([
    prksApiRequest(path(workId), { signal }),
    prksApiRequest(path(workId, '/pdf-materialization'), { signal }),
  ])
  return parsePdfDetails(work, materialization)
}

export function fetchPdfCopy(workId: string, options: { tags: boolean, signal: AbortSignal }): Promise<DownloadedFile> {
  return prksApiDownload(path(workId, '/pdf-copy'), { signal: options.signal, query: options.tags ? { tags: 'include' } : undefined })
}

export function fetchOriginalPdf(workId: string, signal: AbortSignal): Promise<DownloadedFile> {
  return prksApiDownload(path(workId, '/pdf-original'), { signal })
}
