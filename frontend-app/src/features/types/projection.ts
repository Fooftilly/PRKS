/**
 * Already-grouped File types rows. Order and membership belong to
 * `prksTypesIndexModel` / `prksTypesDetailModel`. This projection does not
 * regroup, sort, or read the durable queue.
 */
import { isWorkFormat, type WorkFormat } from '../../domain/work-format'
import { t } from '../../i18n'
import { hashFromDefinition } from '../search/codec'
import { withKind } from '../search/bangs'

export interface TypesIndexRow {
  readonly value: string
  readonly label: string
  readonly count: number
}

export interface FormatRow {
  readonly value: WorkFormat
  readonly count: number
}

export interface TypesBrowseRow {
  readonly id?: unknown
  readonly title?: unknown
  readonly doc_type?: unknown
}

export interface TypesIndexProjection {
  readonly rows: readonly TypesIndexRow[]
  readonly formats: readonly FormatRow[]
  readonly generation: number
}

export interface TypeDetailProjection {
  readonly docType: string
  /** Set in place of the document type. */
  readonly format: WorkFormat | null
  readonly label: string
  readonly rows: readonly TypesBrowseRow[]
  readonly offlineCached: boolean
  readonly generation: number
}

export function acceptTypesIndexRows(value: unknown): TypesIndexRow[] {
  if (!Array.isArray(value)) return []
  const out: TypesIndexRow[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as { value?: unknown; label?: unknown; count?: unknown }
    const typeValue = typeof record.value === 'string' ? record.value : ''
    if (!typeValue) continue
    const label = typeof record.label === 'string' && record.label ? record.label : typeValue
    const count = Number(record.count)
    out.push({
      value: typeValue,
      label,
      count: Number.isFinite(count) && count > 0 ? count : 0,
    })
  }
  return out
}

function acceptFormats(value: unknown): FormatRow[] {
  return (Array.isArray(value) ? value : []).filter((row): row is FormatRow => isWorkFormat(row?.value) && row.count > 0)
}

export function acceptTypeDetailRows(value: unknown): TypesBrowseRow[] {
  if (!Array.isArray(value)) return []
  const out: TypesBrowseRow[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    out.push(row as TypesBrowseRow)
  }
  return out
}

/** Matches the legacy index row destination. */
export function typeDetailHref(value: string): string {
  return `#/types/${encodeURIComponent(value)}`
}

export function formatHref(format: WorkFormat): string {
  return `#/types/format/${format}`
}

/** The same files in Search, where further limits and a Saved View are possible. */
export function searchHref({ format, docType }: Pick<TypeDetailProjection, 'format' | 'docType'>): string {
  return hashFromDefinition({ mode: 'advanced', q: format ? withKind('', 'format', format) : withKind('', 'type', docType) })
}

/** Matches the legacy "N file(s)" line. */
export function typeFileCountLabel(count: number): string {
  const n = Number(count) || 0
  return t('types.fileCount', { count: n })
}

export function buildTypesIndexProjection(input: {
  rows?: unknown
  formats?: unknown
  generation: number
}): TypesIndexProjection {
  return {
    formats: acceptFormats(input.formats),
    rows: acceptTypesIndexRows(input.rows),
    generation: input.generation,
  }
}

export function buildTypeDetailProjection(input: {
  docType?: unknown
  format?: unknown
  label?: unknown
  rows?: unknown
  offlineCached?: boolean
  generation: number
}): TypeDetailProjection {
  const docType = typeof input.docType === 'string' && input.docType ? input.docType : 'misc'
  const label = typeof input.label === 'string' && input.label ? input.label : docType
  return {
    docType,
    format: isWorkFormat(input.format) ? input.format : null,
    label,
    rows: acceptTypeDetailRows(input.rows),
    offlineCached: input.offlineCached === true,
    generation: input.generation,
  }
}
