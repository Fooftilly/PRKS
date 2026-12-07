/** What the Person merge dialog shows, as pure functions of the preview. */
import { roleLabel } from '../../domain/labels'
import type { PersonMergePreview } from '../../api/person-merge'
import { t, type PlainMessageKey } from '../../i18n'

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

const FIELD_LABELS: Record<string, PlainMessageKey> = {
  first_name: 'personMerge.field.firstName',
  last_name: 'personMerge.field.lastName',
  about: 'personMerge.field.about',
  image_url: 'personMerge.field.imageUrl',
  birth_date: 'personMerge.field.birthDate',
  death_date: 'personMerge.field.deathDate',
  link_wikipedia: 'personMerge.field.linkWikipedia',
  link_stanford_encyclopedia: 'personMerge.field.linkStanford',
  link_iep: 'personMerge.field.linkIep',
  links_other: 'personMerge.field.linksOther',
}

function fieldLabel(field: string): string {
  const key = Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field] : undefined
  return key ? t(key) : field
}

function quoted(value: string): string {
  return value ? t('personMerge.quoted', { value }) : t('personMerge.noName')
}

export function personName(row: PersonMergeRow): string {
  return `${String(row.first_name || '').trim()} ${String(row.last_name || '').trim()}`.trim()
}

/** What tells two Persons with one name apart in the picker. */
export function personDetail(row: PersonMergeRow): string {
  const parts: string[] = []
  const aliases = String(row.aliases || '').trim()
  if (aliases) parts.push(t('personMerge.aliases', { aliases }))
  const roles = Array.isArray(row.assigned_roles) ? row.assigned_roles.filter(Boolean) : []
  if (roles.length) parts.push(t('personMerge.roles', { roles: roles.map(roleLabel).join(', ') }))
  return parts.join(' · ') || row.id
}

/** What moves, in short sentences, for the summary list. */
export function mergeSummary(preview: PersonMergePreview): string[] {
  const target = quoted(preview.target.name)
  const lines: string[] = []
  const { moved, shared, works } = preview.credits
  if (moved + shared) lines.push(t('personMerge.summary.credits', { count: works }))
  if (moved) lines.push(t('personMerge.summary.moved', { count: moved, target }))
  if (shared) lines.push(t('personMerge.summary.shared', { count: shared, target }))
  if (preview.groups.added.length) {
    lines.push(t('personMerge.summary.groups', { groups: preview.groups.added.map((group) => group.name).join(', ') }))
  }
  if (preview.aliases.added.length) lines.push(t('personMerge.summary.aliases', { aliases: preview.aliases.added.join(', ') }))
  for (const entry of preview.fields.filled) {
    lines.push(t('personMerge.summary.filled', { target, field: fieldLabel(entry.field), value: quoted(entry.value) }))
  }
  for (const entry of preview.fields.dropped) {
    lines.push(t('personMerge.summary.dropped', {
      target, field: fieldLabel(entry.field), kept: quoted(entry.kept), value: quoted(entry.value),
    }))
  }
  if (preview.drafts) lines.push(t('personMerge.summary.drafts', { count: preview.drafts, target }))
  lines.push(t('personMerge.summary.links', { source: quoted(preview.source.name), target }))
  return lines
}

const REFUSALS: Record<string, PlainMessageKey> = {
  MERGE_SAME_PERSON: 'personMerge.refusal.samePerson',
  ENTITY_NOT_FOUND: 'personMerge.refusal.notFound',
  PERSON_MERGED: 'personMerge.refusal.merged',
  MERGE_PLAN_CHANGED: 'personMerge.refusal.planChanged',
  MERGE_LINK_NOTE_TOO_LONG: 'personMerge.refusal.linkNoteTooLong',
  REQUEST_CLOSED: 'personMerge.refusal.closed',
}

export function mergeRefusalMessage(code: string | null | undefined): string {
  const key = code && Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : undefined
  return t(key ?? 'personMerge.refusal.failed')
}
