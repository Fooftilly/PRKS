/**
 * What the merge dialog shows and sends, as pure functions of the preview.
 *
 * Each decision the server names (`preview.choices`) is one question with
 * one option per side, and `both` for a note. A Version that would freeze its
 * inherited title or abstract keeps it unless the user lets it inherit the
 * target's value; that answer is sent only when it is `target`.
 */
import { joinFacts } from '../../i18n/bidi'
import type { MergeAnswer, WorkFacts, WorkMergePreview } from '../../api/work-merge'
import { parseServerInstant } from '../../domain/server-time'
import { isWorkStatus } from '../../domain/work-status'
import { roleLabel, workStatusLabel } from '../../domain/labels'
import { formatters, t, type PlainMessageKey } from '../../i18n'
import { paperCopyLine } from '../work/paper-copy'

export interface MergeOption {
  value: MergeAnswer
  label: string
  detail: string
}

export interface MergeDecision {
  name: string
  label: string
  options: MergeOption[]
  /** Both whole notes, when an option shows only the start of one. */
  compare?: { source: string, target: string }
}

export interface MergeVersionChoice {
  choice: string
  field: 'title' | 'abstract'
  /** The checkbox: let this Version show the target's value. */
  inherit: string
  /** What happens unchecked. */
  keep: string
}

/** One moved Version and the values it would freeze, title before abstract. */
export interface MergeVersionGroup {
  manifestation_id: string
  label: string
  choices: MergeVersionChoice[]
}

/** The tab that opens the dialog, and whether it still shows what it showed then. */
export interface MergeOpener {
  tabId?: string
  owns: () => boolean
}

/** How a merge dialog opens: `target` is the file to keep, picked already. */
export interface MergeOpening {
  returnFocus?: HTMLElement | null
  opener?: MergeOpener
  target?: { id: string, title?: string }
}

/** A Work as the picker and the preview name it: its title, then what tells two alike apart. */
export interface MergeWorkRow {
  id: string | number
  title?: string | null
  year?: string | number | null
  author_text?: string | null
  linked_authors?: string | null
  linked_people?: unknown
  source_kind?: string | null
  doc_type?: string | null
  manifestation_count?: number | null
  created_at?: string | null
  file_path?: string | null
  thumb_page?: string | number | null
  thumb_url?: string | null
}

function fieldName(field: string): string {
  return field === 'title' ? t('workMerge.field.title') : field === 'abstract' ? t('workMerge.field.abstract') : field
}

function noteLabel(kind: string): string {
  return kind === 'research' ? t('workMerge.label.researchNotes') : kind === 'private' ? t('workMerge.label.reminders') : kind
}

function quoted(value: string): string {
  return value ? t('workMerge.quoted', { value }) : t('workMerge.none')
}

function statusText(value: string): string {
  return isWorkStatus(value) ? workStatusLabel(value) : value
}

/** One question per decision the plan needs. */
export function mergeDecisions(preview: WorkMergePreview): MergeDecision[] {
  const sides = (source: string, target: string): MergeOption[] => [
    { value: 'target', label: t('workMerge.targetSide'), detail: target },
    { value: 'source', label: t('workMerge.sourceSide'), detail: source },
  ]
  return preview.choices.map((name): MergeDecision => {
    if (name === 'folder') {
      return { name, label: t('workMerge.label.folder'), options: sides(preview.folder.source?.title ?? '', preview.folder.target?.title ?? '') }
    }
    if (name === 'playlist') {
      return { name, label: t('workMerge.label.playlist'), options: sides(preview.playlist.source?.title ?? '', preview.playlist.target?.title ?? '') }
    }
    if (name === 'status') {
      return { name, label: t('workMerge.label.status'), options: sides(statusText(preview.status.source), statusText(preview.status.target)) }
    }
    if (name === 'author_text') {
      return { name, label: t('workMerge.label.authorText'), options: sides(preview.author_text.source, preview.author_text.target) }
    }
    if (name === 'quote_permission') {
      return { name, label: t('fieldLabel.work.quotePermission'), options: sides(preview.quote_permission.source, preview.quote_permission.target) }
    }
    if (name === 'paper') {
      const line = (side: 'source' | 'target') => paperCopyLine({ copy_kind: 'paper', ...preview.paper[side] })
      return { name, label: t('workMerge.label.paper'), options: sides(line('source'), line('target')) }
    }
    const kind = name.startsWith('note:') ? name.slice(5) : name
    const note = preview.notes[kind]
    // The server counts code points, so the excerpt is measured the same way.
    const excerpt = (side: 'source' | 'target') => {
      if (!note) return ''
      const { chars, excerpt: start, text } = note[side]
      return start !== text ? t('workMerge.excerpt', { start, shown: Array.from(start).length, count: chars }) : start
    }
    const partial = !!note && (note.source.excerpt !== note.source.text || note.target.excerpt !== note.target.text)
    return {
      name,
      label: noteLabel(kind),
      options: [
        ...sides(excerpt('source'), excerpt('target')),
        { value: 'both', label: t('workMerge.keepBoth'), detail: t('workMerge.keepBothDetail') },
      ],
      ...(partial && note ? { compare: { source: note.source.text, target: note.target.text } } : {}),
    }
  })
}

export function workAuthor(row: MergeWorkRow): string {
  return String(window.prksWholeAuthors?.(row) || row.linked_authors || row.author_text || '').trim()
}

/** The preview always includes the ID. The picker can omit it for distinct titles. */
export function workDetail(row: MergeWorkRow, includeId = true, facts?: WorkFacts): string {
  const authors = workAuthor(row)
  const count = typeof row.manifestation_count === 'number' && row.manifestation_count > 1
    ? t('workMerge.versionCount', { count: row.manifestation_count }) : ''
  const added = facts ? formatters().dateTime(parseServerInstant(facts.created_at)) : ''
  return joinFacts([
    authors, String(row.year ?? '').trim(), String(row.doc_type || '').trim(), count,
    added ? t('workMerge.added', { date: added }) : '', facts?.folder?.title ?? '', includeId ? row.id : '',
  ]) || String(row.id)
}

/** How much is in a file. */
export function workContents(facts: WorkFacts): string {
  return joinFacts([
    facts.pages === null ? '' : t('workMerge.pages', { count: facts.pages }),
    facts.note_words ? t('workMerge.noteWords', { count: facts.note_words }) : t('workMerge.noNotes'),
    facts.highlights ? t('workMerge.highlights', { count: facts.highlights }) : t('workMerge.noHighlights'),
    facts.other_marks ? t('workMerge.otherMarks', { count: facts.other_marks }) : '',
    facts.tags ? t('workMerge.tagCount', { count: facts.tags }) : t('workMerge.noTags'),
  ])
}

/** The file that would go holds more of the person's own work than the one that stays. */
export function sourceHoldsMore({ source, target }: Pick<WorkMergePreview, 'source' | 'target'>): boolean {
  const marks = (work: WorkFacts) => work.highlights + work.other_marks
  const more = [source.note_words - target.note_words, marks(source) - marks(target)]
  return more.every(by => by >= 0) && more.some(by => by > 0)
}

/** Each moved Version whose title or abstract would freeze, with the inherit alternative per value. */
export function mergeVersionChoices(preview: WorkMergePreview): MergeVersionGroup[] {
  const groups = new Map<string, MergeVersionGroup>()
  for (const entry of preview.versions.frozen) {
    const field = fieldName(entry.field)
    let group = groups.get(entry.manifestation_id)
    if (!group) {
      group = { manifestation_id: entry.manifestation_id, label: t('workMerge.version', { id: entry.manifestation_id }), choices: [] }
      groups.set(entry.manifestation_id, group)
    }
    group.choices.push({
      choice: entry.choice,
      field: entry.field,
      inherit: t('workMerge.inherit', { field, value: quoted(entry.target_value) }),
      keep: t('workMerge.keepOwn', { field, value: quoted(entry.value) }),
    })
  }
  for (const group of groups.values()) {
    group.choices.sort((a, b) => (a.field === b.field ? 0 : a.field === 'title' ? -1 : 1))
  }
  return [...groups.values()]
}

/** What moves, in short sentences, for the summary list. */
export function mergeSummary(preview: WorkMergePreview): string[] {
  const list = (items: string[]): string => formatters().list(items, 'unit')
  const versions = t('workMerge.versionCount', { count: preview.versions.moved })
  const target = quoted(preview.target.title)
  const lines = [
    preview.versions.files
      ? t('workMerge.summary.moved', { versions, count: preview.versions.files, target })
      : t('workMerge.summary.withoutFiles', { versions, target }),
  ]
  if (preview.tags.added.length) lines.push(t('workMerge.summary.tags', { tags: list(preview.tags.added.map((tag) => tag.name)) }))
  if (preview.roles.moved.length) {
    const people = preview.roles.moved.map((row) => t('workMerge.summary.person', { name: row.name, role: roleLabel(row.role_type) }))
    lines.push(t('workMerge.summary.people', { people: list(people) }))
  }
  if (preview.citations.arguments.length) {
    lines.push(t('workMerge.summary.arguments', { count: preview.citations.arguments.length }))
  }
  const argumentNames = new Map(preview.citations.arguments.map((row) => [row.id, row.name]))
  for (const entry of preview.citations.collapsed) {
    const name = argumentNames.get(entry.argument_id)
    const argument = name ? t('workMerge.summary.argument', { name: quoted(name), id: entry.argument_id }) : entry.argument_id
    lines.push(entry.pages
      ? t('workMerge.summary.collapsedPages', { argument, pages: quoted(entry.pages) })
      : t('workMerge.summary.collapsedNoPages', { argument }))
  }
  for (const entry of preview.versions.shows_target) {
    lines.push(t('workMerge.summary.showsTarget', { field: fieldName(entry.field), value: quoted(entry.target_value) }))
  }
  if (preview.imported_items) lines.push(t('workMerge.summary.imported', { count: preview.imported_items }))
  lines.push(t('workMerge.summary.links', { source: quoted(preview.source.title) }))
  return lines
}

/** The answers to send: every decision, and each Version that inherits. */
export function mergeAnswers(
  preview: WorkMergePreview,
  decisions: Record<string, MergeAnswer | undefined>,
  inherit: Record<string, boolean | undefined>,
): Record<string, MergeAnswer> | null {
  const out: Record<string, MergeAnswer> = {}
  for (const name of preview.choices) {
    const answer = decisions[name]
    if (!answer) return null
    out[name] = answer
  }
  for (const entry of preview.versions.frozen) {
    if (inherit[entry.choice]) out[entry.choice] = 'target'
  }
  return out
}

const REFUSALS: Record<string, PlainMessageKey> = {
  MERGE_SAME_WORK: 'workMerge.refusal.same',
  ENTITY_NOT_FOUND: 'workMerge.refusal.notFound',
  WORK_MERGED: 'workMerge.refusal.merged',
  MERGE_BLOCKED: 'workMerge.refusal.blocked',
  MERGE_PLAN_CHANGED: 'workMerge.refusal.planChanged',
  MERGE_CHOICE_REQUIRED: 'workMerge.refusal.choiceRequired',
  MERGE_NOTE_TOO_LONG: 'workMerge.refusal.noteTooLong',
  MERGE_SUMMARY_TOO_LONG: 'workMerge.refusal.summaryTooLong',
  MERGE_LINK_NOTE_TOO_LONG: 'workMerge.refusal.linkNoteTooLong',
  REQUEST_CLOSED: 'workMerge.refusal.closed',
}

export function mergeRefusalMessage(code: string | null | undefined): string {
  return t(code && Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : 'workMerge.refusal.failed')
}
