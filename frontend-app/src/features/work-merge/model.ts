/**
 * What the merge dialog shows and sends, as pure functions of the preview.
 *
 * Each decision the server names (`preview.choices`) is one question with
 * one option per side, and `both` for a note. A Version that would freeze its
 * inherited title or abstract keeps it unless the user lets it inherit the
 * target's value; that answer is sent only when it is `target`.
 */
import type { MergeAnswer, WorkMergePreview } from '../../api/work-merge'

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
  doc_type?: string | null
  manifestation_count?: number | null
}

const FIELD_LABELS: Record<string, string> = { title: 'Title', abstract: 'Abstract' }

function noteLabel(kind: string): string {
  return kind === 'research' ? 'Research Notes' : kind === 'private' ? 'Reminders' : kind
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function quoted(value: string): string {
  return value ? `“${value}”` : '(none)'
}

/** One question per decision the plan needs. */
export function mergeDecisions(preview: WorkMergePreview): MergeDecision[] {
  const sides = (source: string, target: string): MergeOption[] => [
    { value: 'target', label: `Keep ${preview.target.title || 'the target'}’s`, detail: target },
    { value: 'source', label: `Keep ${preview.source.title || 'this file'}’s`, detail: source },
  ]
  return preview.choices.map((name): MergeDecision => {
    if (name === 'folder') {
      return { name, label: 'Folder', options: sides(preview.folder.source?.title ?? '', preview.folder.target?.title ?? '') }
    }
    if (name === 'playlist') {
      return { name, label: 'Playlist', options: sides(preview.playlist.source?.title ?? '', preview.playlist.target?.title ?? '') }
    }
    if (name === 'status') return { name, label: 'Progress', options: sides(preview.status.source, preview.status.target) }
    if (name === 'author_text') {
      return { name, label: 'Author text', options: sides(preview.author_text.source, preview.author_text.target) }
    }
    const kind = name.startsWith('note:') ? name.slice(5) : name
    const note = preview.notes[kind]
    // The server counts code points, so the excerpt is measured the same way.
    const excerpt = (side: 'source' | 'target') => {
      if (!note) return ''
      const { chars, excerpt: start, text } = note[side]
      return start !== text ? `${start}… (the first ${Array.from(start).length} of ${chars} characters)` : start
    }
    const partial = !!note && (note.source.excerpt !== note.source.text || note.target.excerpt !== note.target.text)
    return {
      name,
      label: noteLabel(kind),
      options: [
        ...sides(excerpt('source'), excerpt('target')),
        { value: 'both', label: 'Keep both', detail: 'The target’s text, then this file’s, with a rule between them.' },
      ],
      ...(partial && note ? { compare: { source: note.source.text, target: note.target.text } } : {}),
    }
  })
}

/** The line under a Work's title: authors, year, type, Versions and its id. */
export function workDetail(row: MergeWorkRow): string {
  const authors = String(row.linked_authors || row.author_text || '').trim()
  const count = typeof row.manifestation_count === 'number' && row.manifestation_count > 1
    ? plural(row.manifestation_count, 'Version', 'Versions') : ''
  return [authors, String(row.year ?? '').trim(), String(row.doc_type || '').trim(), count, String(row.id)]
    .filter(Boolean).join(' · ')
}

/** Each moved Version whose title or abstract would freeze, with the inherit alternative per value. */
export function mergeVersionChoices(preview: WorkMergePreview): MergeVersionGroup[] {
  const groups = new Map<string, MergeVersionGroup>()
  for (const entry of preview.versions.frozen) {
    const field = (FIELD_LABELS[entry.field] ?? entry.field).toLowerCase()
    let group = groups.get(entry.manifestation_id)
    if (!group) {
      group = { manifestation_id: entry.manifestation_id, label: `Version ${entry.manifestation_id}`, choices: [] }
      groups.set(entry.manifestation_id, group)
    }
    group.choices.push({
      choice: entry.choice,
      field: entry.field,
      inherit: `Show the target’s ${field} ${quoted(entry.target_value)}`,
      keep: `Unchecked, this Version keeps ${quoted(entry.value)} as its own ${field}.`,
    })
  }
  for (const group of groups.values()) {
    group.choices.sort((a, b) => (a.field === b.field ? 0 : a.field === 'title' ? -1 : 1))
  }
  return [...groups.values()]
}

/** What moves, in short sentences, for the summary list. */
export function mergeSummary(preview: WorkMergePreview): string[] {
  const lines = [
    `${plural(preview.versions.moved, 'Version', 'Versions')} with ${plural(preview.versions.files, 'file', 'files')} move to ${quoted(preview.target.title)}.`,
  ]
  if (preview.tags.added.length) lines.push(`Tags added: ${preview.tags.added.map((tag) => tag.name).join(', ')}.`)
  if (preview.roles.moved.length) {
    lines.push(`People added: ${preview.roles.moved.map((row) => `${row.name} (${row.role_type})`).join(', ')}.`)
  }
  if (preview.citations.arguments.length) {
    lines.push(`${plural(preview.citations.arguments.length, 'Argument', 'Arguments')} will cite the target.`)
  }
  const argumentNames = new Map(preview.citations.arguments.map((row) => [row.id, row.name]))
  for (const entry of preview.citations.collapsed) {
    const name = argumentNames.get(entry.argument_id)
    const pages = entry.pages ? `pages ${quoted(entry.pages)}` : 'no pages'
    lines.push(`${name ? `${quoted(name)} (${entry.argument_id})` : entry.argument_id} cites both files with ${pages}: `
      + 'one citation is dropped and the earlier one stays.')
  }
  for (const entry of preview.versions.shows_target) {
    lines.push(`A moved Version has no ${entry.field} of its own, so it will show the target’s ${quoted(entry.target_value)}.`)
  }
  if (preview.imported_items) lines.push(`${plural(preview.imported_items, 'imported upload', 'imported uploads')} will point at the target.`)
  lines.push(`Links to ${quoted(preview.source.title)} will open the target.`)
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

const REFUSALS: Record<string, string> = {
  MERGE_SAME_WORK: 'A file cannot be merged into itself.',
  ENTITY_NOT_FOUND: 'That file no longer exists.',
  WORK_MERGED: 'That file was already merged into another one.',
  MERGE_BLOCKED: 'These files cannot be merged yet: a person is credited differently on each.',
  MERGE_PLAN_CHANGED: 'The files changed since this preview. Review the new preview, then merge again.',
  MERGE_CHOICE_REQUIRED: 'Choose what to keep for every difference.',
  MERGE_NOTE_TOO_LONG: 'The joined notes would be too long. Keep one of them.',
  MERGE_ATTEMPT_CLOSED: 'This merge was stopped before it ran. Nothing was merged. Try again.',
}

export function mergeRefusalMessage(code: string | null | undefined): string {
  return (code && REFUSALS[code]) || 'PRKS could not complete the merge. Check your connection and try again.'
}
