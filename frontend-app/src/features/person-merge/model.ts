/** What the Person merge dialog shows, as pure functions of the preview. */
import type { PersonMergePreview } from '../../api/person-merge'

/** The tab that opens the dialog, and whether it still shows that Person. */
export interface PersonMergeOpener {
  tabId?: string
  owns: () => boolean
}

export interface PersonMergeOpening {
  returnFocus?: HTMLElement | null
  opener?: PersonMergeOpener
}

/** A Person as the picker lists it. */
export interface PersonMergeRow {
  id: string
  first_name?: string | null
  last_name?: string | null
  aliases?: string | null
  assigned_roles?: string[] | null
}

const FIELD_LABELS: Record<string, string> = {
  first_name: 'first name',
  last_name: 'last name',
  about: 'biography',
  image_url: 'image',
  birth_date: 'birth date',
  death_date: 'death date',
  link_wikipedia: 'Wikipedia link',
  link_stanford_encyclopedia: 'Stanford Encyclopedia link',
  link_iep: 'IEP link',
  links_other: 'other links',
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function quoted(value: string): string {
  return value ? `“${value}”` : '(no name)'
}

export function personName(row: PersonMergeRow): string {
  return `${String(row.first_name || '').trim()} ${String(row.last_name || '').trim()}`.trim()
}

/** What tells two Persons with one name apart in the picker. */
export function personDetail(row: PersonMergeRow): string {
  const parts: string[] = []
  const aliases = String(row.aliases || '').trim()
  if (aliases) parts.push(`Aliases: ${aliases}`)
  const roles = Array.isArray(row.assigned_roles) ? row.assigned_roles.filter(Boolean) : []
  if (roles.length) parts.push(`Roles: ${roles.join(', ')}`)
  return parts.join(' · ') || row.id
}

/** What moves, in short sentences, for the summary list. */
export function mergeSummary(preview: PersonMergePreview): string[] {
  const target = quoted(preview.target.name)
  const lines: string[] = []
  const { moved, shared, works } = preview.credits
  if (moved + shared) lines.push(`Credits on ${plural(works, 'file', 'files')} change.`)
  if (moved) lines.push(`${plural(moved, 'credit moves', 'credits move')} to ${target}.`)
  if (shared) {
    lines.push(`${plural(shared, 'credit is', 'credits are')} already held by ${target}, so ${shared === 1
      ? 'the duplicate is' : 'the duplicates are'} removed.`)
  }
  if (preview.groups.added.length) {
    lines.push(`Groups added: ${preview.groups.added.map((group) => group.name).join(', ')}.`)
  }
  if (preview.aliases.added.length) lines.push(`Aliases added: ${preview.aliases.added.join(', ')}.`)
  for (const entry of preview.fields.filled) {
    lines.push(`${target} has no ${FIELD_LABELS[entry.field] || entry.field}, so it takes ${quoted(entry.value)}.`)
  }
  for (const entry of preview.fields.dropped) {
    lines.push(`${target} keeps its ${FIELD_LABELS[entry.field] || entry.field} ${quoted(entry.kept)}; `
      + `${quoted(entry.value)} is dropped.`)
  }
  if (preview.drafts) lines.push(`${plural(preview.drafts, 'Processing draft credits', 'Processing drafts credit')} ${target} instead.`)
  lines.push(`Links to ${quoted(preview.source.name)} will open ${target}.`)
  return lines
}

const REFUSALS: Record<string, string> = {
  MERGE_SAME_PERSON: 'A person cannot be merged into themselves.',
  ENTITY_NOT_FOUND: 'That person no longer exists.',
  PERSON_MERGED: 'That person was already merged into another one.',
  MERGE_PLAN_CHANGED: 'These people changed since this preview. Review the new preview, then merge again.',
  MERGE_ATTEMPT_CLOSED: 'This merge was stopped before it ran. Nothing was merged. Try again.',
}

export function mergeRefusalMessage(code: string | null | undefined): string {
  return (code && REFUSALS[code]) || 'PRKS could not complete the merge. Check your connection and try again.'
}
