/** Typed client for GET /api/backups (owner only): the last backup, and what a restore would replace. */
import { t } from '../i18n'
import { PrksApiError, prksApiRequest, prksCoordinatedMutation } from './http'
import type { BackupEntry, BackupOverview, LibraryContents } from './generated/openapi'

export type { BackupOverview, LibraryContents }

const COUNTS = ['works', 'pdf_files', 'persons', 'annotations'] as const

function valid(payload: unknown): payload is BackupOverview {
  const { last_backup: last, library, recordings } = (payload ?? {}) as Partial<BackupOverview>
  const knownLast = last === null || (typeof last?.created_at === 'string' && Number.isInteger(last.left_out_files))
  return knownLast && Number.isInteger(recordings?.files) && Number.isInteger(recordings?.bytes) && !!library && COUNTS.every((name) => Number.isInteger(library[name]))
}

export async function getBackupOverview(signal?: AbortSignal): Promise<BackupOverview> {
  const payload = await prksApiRequest('/api/backups', { signal })
  if (!valid(payload)) throw new PrksApiError(t('settings.backup.overviewFailed'), 200, 'invalid_response')
  return payload
}

export function isOwnerOnly(error: unknown): boolean {
  return error instanceof PrksApiError && !error.local && error.status === 403
}

export type EntryKind = BackupEntry['kind']
export type { BackupEntry }

const STATES: readonly string[] = ['missing', 'same', 'older', 'newer', 'merged', 'name_taken'] satisfies BackupEntry['state'][]

/** Why a request about the uploaded backup was refused. */
export function backupRefusal(error: unknown): string {
  return error instanceof PrksApiError && typeof error.detail === 'string' ? error.detail : ''
}

/** True when it is not known whether the request changed the library. */
export function outcomeUnknown(error: unknown): boolean {
  return !(error instanceof PrksApiError) || error.code === 'invalid_response' || (error.status >= 500 && !backupRefusal(error))
}

const readReason = (payload: unknown): unknown => (payload as { reason?: unknown } | null)?.reason

/** In order with every write: while entries come back, the upload is held and a read of it is refused. */
function post(path: string, body: unknown): Promise<unknown> {
  return prksCoordinatedMutation(path, { body: JSON.stringify(body), readError: readReason })
}

function isEntry(value: unknown): value is BackupEntry {
  const entry = value as Partial<BackupEntry> | null
  return typeof entry?.id === 'string' && typeof entry.kind === 'string' && typeof entry.title === 'string'
    && typeof entry.changed_at === 'string' && STATES.includes(String(entry.state)) && Array.isArray(entry.needs)
}

/** The entries of the uploaded backup, each with its state in the library. Changes nothing. */
export async function readBackupEntries(token: string): Promise<BackupEntry[]> {
  const entries = (await post('/api/backups/contents', { token }) as { entries?: unknown } | null)?.entries
  if (!Array.isArray(entries) || !entries.every(isEntry)) {
    throw new PrksApiError(t('settings.bringBack.readFailed'), 200, 'invalid_response')
  }
  return entries
}

/** Adds missing entries of the uploaded backup, with what they need; how many of each kind. */
export async function bringBackEntries(token: string, entries: readonly BackupEntry[]): Promise<Partial<Record<EntryKind, number>>> {
  const payload = await post('/api/backups/bring-back', { token, entries: entries.map(({ kind, id }) => ({ kind, id })) })
  const added = (payload as { added?: unknown } | null)?.added
  if (!added || typeof added !== 'object') throw new PrksApiError(t('settings.bringBack.unconfirmed'), 200, 'invalid_response')
  return added
}
