/**
 * Typed client for the outside sources. The PRKS server
 * asks them and downloads from them; the page never does.
 */
import { sourceOf } from '../domain/sources'
import { t, type LiveText } from '../i18n'
import { PrksApiError, prksApiRequest } from './http'
import type { SourceItem as SourceItemAnswer } from './generated/openapi'

/** A PDF that PRKS can take from a source. The object stands for one choice in one form. */
export class SourcePdf {
  constructor(
    readonly source: string,
    /** The item it belongs to. */
    readonly id: string,
    /** The name inside the item. */
    readonly name: string,
    readonly title: string,
    /** In bytes, 0 when the source does not say. */
    readonly size: number,
  ) {}
}

export interface SourceItem extends Omit<SourceItemAnswer, 'pdfs'> {
  pdfs: readonly SourcePdf[]
}

/** Where a PDF that a person downloaded comes from. */
export interface SavedFrom {
  readonly source: string
  readonly id: string
  readonly version: string
  readonly rights: string
}

export const savedFrom = ({ source, id, version, rights }: SourceItem): SavedFrom => ({ source, id, version, rights })

export async function readSourceItem(source: string, id: string, signal?: AbortSignal): Promise<SourceItem> {
  const answer = await prksApiRequest('/api/sources/describe', { method: 'POST', body: JSON.stringify({ source, id }), signal }) as Partial<SourceItemAnswer> | null
  if (!answer || typeof answer.source !== 'string' || typeof answer.id !== 'string' || typeof answer.url !== 'string' || !answer.fields ||
      !Array.isArray(answer.pdfs) || !Array.isArray(answer.parts)) {
    throw new PrksApiError('PRKS answered about the item in a form it cannot read.', 200, 'invalid_response')
  }
  const item = answer as SourceItemAnswer
  return { ...item, pdfs: item.pdfs.map((pdf) => new SourcePdf(item.source, item.id, pdf.name, pdf.title, pdf.size)) }
}

/** A refusal that says that nothing was stored, although its status is not a 4xx. */
export const SOURCE_REFUSALS: readonly string[] = ['SOURCE_UNAVAILABLE', 'SOURCE_BUSY']

/** Why the source gave no PDF, or null for another failure. `source` is its id. */
export function sourceFailure(error: unknown, source: string): LiveText | null {
  const site = sourceOf(source)?.nameInText ?? source
  switch (error instanceof PrksApiError ? error.code : null) {
    case 'SOURCE_UNAVAILABLE': return () => t('addSource.item.unavailable', { site })
    case 'SOURCE_BUSY': return () => t('addSource.item.busy', { site })
    case 'SOURCE_FILE_NOT_OFFERED': return () => t('addSource.item.notOffered', { site })
    default: return null
  }
}

/** The rights as a source states them, for people. */
export const rightsText = (rights: string): string => (rights === 'public' ? t('addSource.item.publicDomain') : rights || t('addSource.item.rightsUnknown'))

/** Who can read the whole item at the source, or ''. */
export function viewText(item: SourceItem): string {
  switch (item.view) {
    case 'full': return t('addSource.item.view.full')
    case 'us': return t('addSource.item.view.us')
    case 'not_us': return t('addSource.item.view.notUs')
    case 'search': return t('addSource.item.view.search')
    default: return ''
  }
}

/** Why PRKS does not save this item by itself, or ''. */
export function whyNotSaved(item: SourceItem): string {
  const site = sourceOf(item.source)?.nameInText ?? item.source
  switch (item.why_not) {
    case 'lent': return t('addSource.item.why.lent', { site })
    case 'closed': return t('addSource.item.why.closed', { site })
    case 'no_pdf': return t('addSource.item.why.noPdf', { site })
    case 'not_by_program': return t('addSource.item.why.notByProgram', { site })
    case 'not_public': return t('addSource.item.why.notPublic', { site })
    case 'issue': return t('addSource.item.why.issue', { site })
    case 'volume': return t('addSource.item.why.volume', { site })
    case 'members': return t('addSource.item.why.members', { site })
    case 'search_only': return t('addSource.item.why.searchOnly', { site })
    default: return ''
  }
}
