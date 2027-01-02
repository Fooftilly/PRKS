import type { ReadingPlace } from '../../api/generated/openapi'
import { assetIdOf } from '../passages/model'
import type { Book } from './package'

/** The e-book, Markdown or text file of a source. */
export interface WorkBook {
  readonly assetId: string
  readonly url: string
  readonly format: Book['format']
  /** Where this account stopped in it. */
  readonly left: ReadingPlace | null
}

export function bookOfWork(work: Record<string, unknown>): WorkBook | null {
  const file = work.book as { url?: unknown; format?: unknown } | null | undefined
  if (!file || typeof file.url !== 'string') return null
  return { assetId: assetIdOf(file.url), url: file.url, format: file.format === 'md' || file.format === 'txt' ? file.format : 'epub', left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}
