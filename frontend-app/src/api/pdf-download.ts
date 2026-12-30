/** The PDF a user takes away: `GET /api/works/:id/pdf-copy` and `/pdf-original`, and what the copy will say (`/pdf-details`). */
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

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter(Boolean) : [])

/** `materialization` also names highlights that a finished write had to leave out of the file. */
export function parsePdfDetails(payload: unknown, materialization: unknown): PdfDetails {
  const said = record(payload)
  const { stale, pdf_missing_annotation_ids: missing } = record(materialization)
  return {
    title: text(said.title), authors: names(said.authors).join('; '), date: text(said.date),
    journal: text(said.journal), volume: text(said.volume), issue: text(said.issue), pages: text(said.pages),
    doi: text(said.doi), publisher: text(said.publisher), abstract: text(said.abstract), tags: names(said.tags),
    highlightsBehind: stale === true || (Array.isArray(missing) && missing.length > 0),
  }
}

const path = (workId: string, end: string): string => `/api/works/${encodeURIComponent(workId)}${end}`

export async function fetchPdfDetails(workId: string, signal?: AbortSignal): Promise<PdfDetails> {
  const [said, materialization] = await Promise.all([
    prksApiRequest(path(workId, '/pdf-details'), { signal }),
    prksApiRequest(path(workId, '/pdf-materialization'), { signal }),
  ])
  return parsePdfDetails(said, materialization)
}

export function fetchPdfCopy(workId: string, options: { tags: boolean, signal: AbortSignal }): Promise<DownloadedFile> {
  return prksApiDownload(path(workId, '/pdf-copy'), { signal: options.signal, query: options.tags ? { tags: 'include' } : undefined })
}

export function fetchOriginalPdf(workId: string, signal: AbortSignal): Promise<DownloadedFile> {
  return prksApiDownload(path(workId, '/pdf-original'), { signal })
}
