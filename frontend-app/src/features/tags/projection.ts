import { t } from '../../i18n'
import { indexName, type IndexedName } from '../name-filter'

/**
 * Every tag for `#/tags`, with its use. Order is the coordinator's `fetchTags` order.
 * Scale and the CSS color guard match the legacy page. This projection does
 * not fetch, sort, or read the durable queue.
 */

const TAG_COLOR_FALLBACK = '#6d6cf7'
const MIN_SCALE = 0.85
const MAX_SCALE = 1.85
const SAFE_COLOR_KEYWORDS = new Set([
  'red',
  'green',
  'blue',
  'yellow',
  'orange',
  'purple',
  'pink',
  'brown',
  'black',
  'white',
  'gray',
  'grey',
  'cyan',
  'magenta',
  'lime',
  'maroon',
  'navy',
  'olive',
  'teal',
  'aqua',
  'fuchsia',
  'silver',
])

/** A field as the server last gave it. */
export interface AcknowledgedField {
  readonly value: string
  readonly revision: number
  /** The edit of this device that the row shows instead, which the server has not answered yet. */
  readonly pendingOp?: string
}

export interface TagCloudRow extends IndexedName {
  readonly name: string
  readonly color: string
  readonly workCount: number
  readonly folderCount: number
  readonly total: number
  readonly scale: string
  readonly borderWidth: string
  readonly searchHash: string
  readonly encodedName: string
  /** A rename the server refused, and the tag that has the name. */
  readonly nameTaken: { readonly name: string; readonly tagId: string } | null
  readonly base: { readonly name: AcknowledgedField; readonly color: AcknowledgedField }
}

export interface TagsProjection {
  readonly rows: readonly TagCloudRow[]
  readonly generation: number
}

/**
 * The colors a tag can get. Each has a contrast of 3:1 or more against the
 * surfaces of the light and the dark theme.
 */
export const TAG_COLORS = [
  { value: '#6d6cf7', label: () => t('tags.colors.violet') },
  { value: '#3d8f6e', label: () => t('tags.colors.green') },
  { value: '#c65d26', label: () => t('tags.colors.orange') },
  { value: '#6b7c9f', label: () => t('tags.colors.slate') },
  { value: '#cb4a80', label: () => t('tags.colors.crimson') },
  { value: '#2f82a8', label: () => t('tags.colors.blue') },
  { value: '#967824', label: () => t('tags.colors.olive') },
  { value: '#8f64c8', label: () => t('tags.colors.purple') },
] as const

export function safeTagCssColor(raw: unknown, fallback: string = TAG_COLOR_FALLBACK): string {
  const value = String(raw || '').trim()
  const fb = fallback || TAG_COLOR_FALLBACK
  if (/^#[0-9a-fA-F]{3}$/.test(value)) return value
  if (/^#[0-9a-fA-F]{6}$/.test(value)) return value
  if (/^#[0-9a-fA-F]{8}$/.test(value)) return value
  if (SAFE_COLOR_KEYWORDS.has(value.toLowerCase())) return value
  return fb
}

/** Legacy cloud scale: log10 of usage, 0.85–1.85, or 1 when every tag ties. */
export function tagCloudScale(total: number, minTotal: number, maxTotal: number): number {
  const logMin = Math.log10(minTotal + 1)
  const logMax = Math.log10(maxTotal + 1)
  const log = Math.log10((total || 0) + 1)
  if (logMax === logMin) return 1
  const t = (log - logMin) / (logMax - logMin)
  return MIN_SCALE + t * (MAX_SCALE - MIN_SCALE)
}

export function tagSearchHash(name: string): string {
  return `#/search?tag=${encodeURIComponent(name)}`
}

function countOf(value: unknown): number {
  const count = Number(value)
  if (!Number.isFinite(count) || count < 0) return 0
  return count
}

export function acceptTagRows(value: unknown): TagCloudRow[] {
  if (!Array.isArray(value)) return []
  const draft: Array<{
    id: string
    name: string
    color: string
    aliases: string[]
    workCount: number
    folderCount: number
    total: number
    nameTaken: TagCloudRow['nameTaken']
    base: TagCloudRow['base']
  }> = []
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as {
      id?: unknown
      name?: unknown
      color?: unknown
      aliases?: unknown
      work_count?: unknown
      folder_count?: unknown
      name_taken?: { name?: unknown; tag_id?: unknown }
      base?: Partial<TagCloudRow['base']>
    }
    const id = record.id == null ? '' : String(record.id)
    if (!id) continue
    const workCount = countOf(record.work_count)
    const folderCount = countOf(record.folder_count)
    const aliases = Array.isArray(record.aliases)
      ? record.aliases.filter((alias): alias is string => typeof alias === 'string')
      : []
    draft.push({
      id,
      name: typeof record.name === 'string' ? record.name : '',
      color: safeTagCssColor(record.color),
      aliases,
      workCount,
      folderCount,
      total: workCount + folderCount,
      nameTaken: record.name_taken
        ? { name: String(record.name_taken.name), tagId: String(record.name_taken.tag_id) }
        : null,
      base: {
        name: record.base?.name ?? { value: String(record.name ?? ''), revision: 0 },
        color: record.base?.color ?? { value: String(record.color ?? ''), revision: 0 },
      },
    })
  }
  const totals = draft.map((row) => row.total)
  const minTotal = totals.length ? Math.min(...totals) : 0
  const maxTotal = totals.length ? Math.max(...totals) : 0
  return draft.map((row) => {
    const scale = tagCloudScale(row.total, minTotal, maxTotal)
    return {
      ...row,
      ...indexName(row.name, row.aliases),
      scale: scale.toFixed(3),
      borderWidth: `${(4 * scale).toFixed(2)}px`,
      searchHash: tagSearchHash(row.name),
      encodedName: encodeURIComponent(row.name),
    }
  })
}

export function buildTagsProjection(input: { tags?: unknown; generation: number }): TagsProjection {
  return { rows: acceptTagRows(input.tags), generation: input.generation }
}
