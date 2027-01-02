/** Typed client for GET /api/storage-use (#2364), owner only: the space that the files of this Library use. */
import { t } from '../i18n'
import type { components } from './generated/openapi'
import { PrksApiError, prksApiRequest } from './http'

export type StorageUse = components['schemas']['StorageUse']
export type StorageKind = StorageUse['kinds'][number]['kind']

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const KINDS: readonly unknown[] = ['pdf', 'video', 'sound', 'picture', 'ebook', 'text', 'file', 'other'] satisfies StorageKind[]

function rows(value: unknown, fits: (row: Record<string, unknown>) => boolean): boolean {
  return Array.isArray(value) && value.every((row: unknown) => typeof row === 'object' && row !== null && fits(row as Record<string, unknown>))
}

export async function getStorageUse(signal?: AbortSignal): Promise<StorageUse> {
  const answer = await prksApiRequest('/api/storage-use', { signal }) as Partial<StorageUse> | null
  if (!rows(answer?.kinds, (row) => KINDS.includes(row.kind) && isCount(row.files) && isCount(row.bytes))
    || !rows(answer?.largest, (row) => KINDS.includes(row.kind) && typeof row.title === 'string' && isCount(row.bytes)
      && (row.work_id === null || typeof row.work_id === 'string'))
    || !rows(answer?.left_out, (row) => typeof row.work_id === 'string' && typeof row.title === 'string' && isCount(row.bytes))) {
    throw new PrksApiError(t('common.unreadableAnswer'), 200, 'invalid_response')
  }
  return answer as StorageUse
}
