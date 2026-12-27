/** Typed client for GET /api/backups (owner only): the last backup, and what a restore would replace. */
import { t } from '../i18n'
import { PrksApiError, prksApiRequest } from './http'
import type { BackupOverview, LibraryContents } from './generated/openapi'

export type { BackupOverview, LibraryContents }

const COUNTS = ['works', 'pdf_files', 'persons', 'annotations'] as const

function valid(payload: unknown): payload is BackupOverview {
  const { last_backup: last, library } = (payload ?? {}) as Partial<BackupOverview>
  const knownLast = last === null || typeof last?.created_at === 'string'
  return knownLast && !!library && COUNTS.every((name) => Number.isInteger(library[name]))
}

export async function getBackupOverview(signal?: AbortSignal): Promise<BackupOverview> {
  const payload = await prksApiRequest('/api/backups', { signal })
  if (!valid(payload)) throw new PrksApiError(t('settings.backup.overviewFailed'), 200, 'invalid_response')
  return payload
}

export function isOwnerOnly(error: unknown): boolean {
  return error instanceof PrksApiError && !error.local && error.status === 403
}
