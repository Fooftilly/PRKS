/**
 * Typed client for the Internet Archive routes (#2368). The PRKS server asks
 * the archive and downloads from it; the page never does.
 */
import { PrksApiError, prksApiRequest } from './http'
import type { ArchiveItemResult } from './generated/openapi'

/** A PDF PRKS can take from the archive. The object stands for one choice in one form. */
export class ArchivePdf {
  constructor(
    readonly identifier: string,
    /** The name inside the item. */
    readonly name: string,
    readonly title: string,
    readonly size: number,
  ) {}
}

export interface ArchiveItem extends Omit<ArchiveItemResult, 'pdfs'> {
  pdfs: readonly ArchivePdf[]
}

/** The one recording that the player keeps: the chosen one, or the only one. */
export function keptRecording(item: ArchiveItem, url: string): ArchiveItem['recordings'][number] | undefined {
  return item.recordings.length === 1 ? item.recordings[0] : item.recordings.find((one) => one.url === url)
}

export async function readArchiveItem(url: string, signal?: AbortSignal): Promise<ArchiveItem> {
  const answer = await prksApiRequest('/api/works/archive-item', { method: 'POST', body: JSON.stringify({ url }), signal }) as Partial<ArchiveItemResult> | null
  if (!answer || typeof answer.identifier !== 'string' || typeof answer.url !== 'string' || !answer.fields ||
      !Array.isArray(answer.pdfs) || !Array.isArray(answer.recordings)) {
    throw new PrksApiError('PRKS answered about the item in a form it cannot read.', 200, 'invalid_response')
  }
  const item = answer as ArchiveItemResult
  return { ...item, pdfs: item.pdfs.map((pdf) => new ArchivePdf(item.identifier, pdf.name, pdf.title, pdf.size)) }
}
