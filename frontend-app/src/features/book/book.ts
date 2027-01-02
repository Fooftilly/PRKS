import type { ReadingPlace } from '../../api/generated/openapi'
import { assetIdOf } from '../passages/model'

/** The e-book of a source. */
export interface WorkBook {
  readonly assetId: string
  readonly url: string
  /** Where this account stopped in it. */
  readonly left: ReadingPlace | null
}

export function bookOfWork(work: Record<string, unknown>): WorkBook | null {
  const file = work.book as { url?: unknown } | null | undefined
  if (!file || typeof file.url !== 'string') return null
  return { assetId: assetIdOf(file.url), url: file.url, left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}
