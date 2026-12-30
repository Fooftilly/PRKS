/**
 * Typed client for the BibTeX and RIS import (#1597):
 * `POST /api/works/import-preview` reads a file and changes nothing;
 * `POST /api/works/import` creates the chosen entries in one transaction, or none.
 */
import { PrksApiError, prksApiRequest } from './http'
import { PRKS_REQUEST_KEY_HEADER } from './request-id'
import type { ImportEntry, ImportEntryError, ImportPreview, ImportRequest, ImportResult } from './generated/openapi'

export type { ImportEntry, ImportEntryError, ImportPreview, ImportResult }
export type ImportFormat = 'bibtex' | 'ris'

const READ_ERROR = 'PRKS answered the import in a form it cannot read.'

function invalid(): PrksApiError {
  return new PrksApiError(READ_ERROR, 200, 'invalid_response')
}

/** A `.ris` file is RIS; anything else (`.bib`, `.bibtex`, text) is read as BibTeX. */
export function importFormat(filename: string): ImportFormat {
  return /\.ris$/i.test(filename) ? 'ris' : 'bibtex'
}

export function parseImportPreview(payload: unknown): ImportPreview {
  const record = payload as Partial<ImportPreview> | null
  if (!record || typeof record !== 'object' || (record.format !== 'bibtex' && record.format !== 'ris')
    || !Array.isArray(record.entries) || !Array.isArray(record.errors)) throw invalid()
  for (const entry of record.entries) {
    if (!entry || typeof entry.number !== 'number' || typeof entry.line !== 'number' || typeof entry.key !== 'string'
      || !entry.fields || typeof entry.fields.title !== 'string' || !Array.isArray(entry.skipped)
      || !Array.isArray(entry.unknown_codes) || !Array.isArray(entry.keyword_fields)
      || !Array.isArray(entry.tags) || !Array.isArray(entry.authors)) throw invalid()
  }
  for (const error of record.errors) {
    if (!error || typeof error.line !== 'number' || typeof error.message !== 'string') throw invalid()
  }
  return record as ImportPreview
}

export function parseImportResult(payload: unknown): ImportResult {
  const record = payload as Partial<ImportResult> | null
  if (!record || !Array.isArray(record.created) || typeof record.folder?.id !== 'string' || typeof record.folder.title !== 'string'
    || !record.created.every((one) => one && typeof one.number === 'number' && typeof one.work_id === 'string' && one.work_id)) {
    throw invalid()
  }
  return record as ImportResult
}

export async function previewImport(format: ImportFormat, text: string): Promise<ImportPreview> {
  return parseImportPreview(await prksApiRequest('/api/works/import-preview', {
    method: 'POST',
    body: JSON.stringify({ format, text }),
  }))
}

/** An entry an import refused as a duplicate: of a Work in this Library, or of an earlier entry. */
export interface ImportConflict {
  number: number
  workId: string | null
  entry: number | null
}

/** The `duplicates` of an `IMPORT_DUPLICATE` refusal, or null when the body holds none. */
export function readImportConflicts(payload: unknown): ImportConflict[] | null {
  const found = (payload as { duplicates?: unknown } | null)?.duplicates
  if (!Array.isArray(found)) return null
  const conflicts: ImportConflict[] = []
  for (const one of found as (Record<string, unknown> | null)[]) {
    if (!one || typeof one.number !== 'number') return null
    conflicts.push({
      number: one.number,
      workId: typeof one.work_id === 'string' && one.work_id ? one.work_id : null,
      entry: typeof one.entry === 'number' ? one.entry : null,
    })
  }
  return conflicts
}

/** What one import does with all its files. */
export type ImportChoices = Required<Pick<ImportRequest, 'folder_id' | 'new_folder' | 'keywords_as_tags' | 'link_authors'>>

/**
 * `importKey` names this import. Sent again with the same file, entries and choices,
 * it answers the first import's Works and creates nothing.
 */
export async function importWorks(
  format: ImportFormat,
  text: string,
  entries: readonly number[],
  choices: ImportChoices,
  importKey: string,
): Promise<ImportResult> {
  return parseImportResult(await prksApiRequest('/api/works/import', {
    method: 'POST',
    body: JSON.stringify({ format, text, entries, ...choices }),
    headers: { [PRKS_REQUEST_KEY_HEADER]: importKey },
    readError: readImportConflicts,
  }))
}
