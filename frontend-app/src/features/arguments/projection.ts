import { verdictLabelFor } from './verdicts'
import type {
  ArgumentDetail,
  ArgumentDetailAvailability,
  ArgumentEditorDraft,
  ArgumentEditorForm,
  ArgumentIndexAvailability,
  ArgumentIndexItem,
  ArgumentIndexSource,
  ArgumentIndexTarget,
  ArgumentKind,
  ArgumentKindFilter,
  ArgumentMentionRef,
  ArgumentResponseRef,
  ArgumentSourceAuthor,
  ArgumentSourcePassage,
  ArgumentSourceRef,
  ArgumentTargetRef,
  ArgumentVerdict,
} from './types'
import { noteName } from '../notes/view'
import { normalizeArgumentKindFilter } from './match'

/**
 * One-way Argument index projection for one owner.
 * Built by the legacy coordinator after `prksEffectiveArgumentRows` and
 * `prksFilterArgumentsByKind` on the complete cached collection.
 */
export interface ArgumentIndexProjection {
  readonly availability: ArgumentIndexAvailability
  readonly kind: ArgumentKindFilter
  readonly items: readonly ArgumentIndexItem[]
  readonly generation: number
}

/**
 * One-way Argument detail projection for one owner.
 * Built by the legacy coordinator after effective detail, pending Position
 * and Argument name overlays, and Work-metadata hydration.
 */
export interface ArgumentDetailProjection {
  readonly availability: ArgumentDetailAvailability
  readonly argument: ArgumentDetail | null
  readonly generation: number
}

function asString(value: unknown): string {
  return value == null ? '' : String(value)
}

function asKind(value: unknown): ArgumentKind {
  return value === 'stance' ? 'stance' : 'argument'
}

function asTargetType(value: unknown): 'position' | 'argument' {
  return value === 'argument' ? 'argument' : 'position'
}

function asIndexTargets(value: unknown): ArgumentIndexTarget[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as { id?: unknown; name?: unknown; type?: unknown; verdict_id?: unknown; verdict_label?: unknown }
      const id = asString(row.id).trim()
      if (!id) return null
      return {
        id, name: asString(row.name), type: asString(row.type),
        verdict_label: verdictLabelFor(asString(row.verdict_id), asString(row.verdict_label)),
      }
    })
    .filter((entry): entry is ArgumentIndexTarget => entry != null)
}

function asIndexSources(value: unknown): ArgumentIndexSource[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as { work_id?: unknown; work_title?: unknown; pages?: unknown }
      const workId = asString(row.work_id).trim()
      if (!workId) return null
      return { work_id: workId, work_title: asString(row.work_title), pages: asString(row.pages) }
    })
    .filter((entry): entry is ArgumentIndexSource => entry != null)
}

export function acceptArgumentIndexItem(value: unknown): ArgumentIndexItem | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const id = asString(row.id).trim()
  if (!id) return null
  const responseCount = Number(row.response_count)
  return {
    id,
    name: asString(row.name).trim() || id,
    kind: asKind(row.kind),
    main_text: asString(row.main_text),
    response_count: Number.isFinite(responseCount) ? responseCount : 0,
    targets: asIndexTargets(row.targets),
    sources: asIndexSources(row.sources),
  }
}

export function acceptArgumentIndexItems(value: unknown): ArgumentIndexItem[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => acceptArgumentIndexItem(item))
    .filter((item): item is ArgumentIndexItem => item != null)
}

function asAuthors(value: unknown): ArgumentSourceAuthor[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as { first_name?: unknown; last_name?: unknown; credit_name?: unknown }
      return {
        first_name: asString(row.first_name),
        last_name: asString(row.last_name),
        credit_name: asString(row.credit_name),
      }
    })
    .filter((entry): entry is ArgumentSourceAuthor => entry != null)
}

function asTargets(value: unknown): ArgumentTargetRef[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as Record<string, unknown>
      const id = asString(row.id).trim()
      if (!id) return null
      return {
        type: asTargetType(row.type),
        id,
        name: asString(row.name).trim() || id,
        kind: asString(row.kind),
        verdict_id: asString(row.verdict_id),
        verdict_label: verdictLabelFor(asString(row.verdict_id), asString(row.verdict_label)),
      }
    })
    .filter((entry): entry is ArgumentTargetRef => entry != null)
}

function asPassage(value: unknown, workId: string, workTitle: string): ArgumentSourcePassage | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const index = (page: unknown) => (Number.isSafeInteger(page) ? (page as number) : 0)
  const quote = asString(row.quote)
  if (!quote) return null
  return {
    title: asString(row.title),
    quote,
    work_id: workId,
    work_title: workTitle,
    asset_id: asString(row.asset_id),
    asset_state: row.asset_state === 'trashed' ? 'trashed' : 'active',
    asset_primary: row.asset_primary === true,
    source_sha256: asString(row.source_sha256) || null,
    source_state: row.source_state === 'replaced' ? 'replaced' : 'current',
    page_index_start: index(row.page_index_start),
    page_index_end: index(row.page_index_end),
    page_label_start: asString(row.page_label_start),
    page_label_end: asString(row.page_label_end),
  }
}

function asSources(value: unknown): ArgumentSourceRef[] {
  if (!Array.isArray(value)) return []
  const out: ArgumentSourceRef[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const workId = asString(row.work_id).trim()
    if (!workId) continue
    const workTitle = asString(row.work_title).trim() || workId
    out.push({
      work_id: workId,
      work_title: workTitle,
      pages: asString(row.pages),
      passage_id: asString(row.passage_id),
      passage: asPassage(row.passage, workId, workTitle),
      authors: asAuthors(row.authors),
    })
  }
  return out
}

function asResponses(value: unknown): ArgumentResponseRef[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as Record<string, unknown>
      const id = asString(row.id).trim()
      if (!id) return null
      return {
        id,
        name: asString(row.name).trim() || id,
        kind: asString(row.kind),
        verdict_id: asString(row.verdict_id),
        verdict_label: verdictLabelFor(asString(row.verdict_id), asString(row.verdict_label)),
      }
    })
    .filter((entry): entry is ArgumentResponseRef => entry != null)
}

/** Files by `work_id`, or free Notes by `note_id`. */
function asMentions(value: unknown, page: 'works' | 'notes'): ArgumentMentionRef[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as { work_id?: unknown; note_id?: unknown; title?: unknown; excerpt?: unknown }
      const id = asString(page === 'notes' ? row.note_id : row.work_id).trim()
      if (!id) return null
      const title = page === 'notes'
        ? noteName({ title: asString(row.title), excerpt: asString(row.excerpt) }) : asString(row.title).trim() || id
      return { id, href: `#/${page}/${encodeURIComponent(id)}`, title }
    })
    .filter((entry): entry is ArgumentMentionRef => entry != null)
}

function asVerdicts(value: unknown): ArgumentVerdict[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const row = entry as { id?: unknown; label?: unknown }
      const id = asString(row.id).trim()
      if (!id) return null
      return { id, label: asString(row.label).trim() || id }
    })
    .filter((entry): entry is ArgumentVerdict => entry != null)
}

/**
 * Narrow an already-effective detail record.
 * A pending create may arrive without responses, mentions, or verdicts —
 * those empty lists are the truth, not a missing snapshot.
 */
export function acceptArgumentDetail(value: unknown): ArgumentDetail | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const id = asString(row.id).trim()
  if (!id) return null
  return {
    id,
    name: asString(row.name).trim() || id,
    kind: asKind(row.kind),
    main_text: asString(row.main_text),
    targets: asTargets(row.targets),
    sources: asSources(row.sources),
    responses: asResponses(row.responses),
    mentions: [...asMentions(row.mentions, 'works'), ...asMentions(row.notes, 'notes')],
    verdicts: asVerdicts(row.verdicts),
  }
}

let argumentEditorMounts = 0

/**
 * Ids for one mounted editor draft.
 * A counter, not a UUID: plain HTTP is a supported LAN origin and has no
 * `crypto.randomUUID`. The ids stay inside this draft.
 */
export function createEditorRowKeys(): () => string {
  const editor = ++argumentEditorMounts
  let next = 0
  return () => {
    next += 1
    return `arg-${editor}-${next}`
  }
}

export function draftFromArgument(
  argument: ArgumentDetail,
  nextRowKey: () => string,
): ArgumentEditorForm {
  return {
    name: argument.name,
    kind: argument.kind,
    main_text: argument.main_text,
    targets: argument.targets.map((target) => ({
      rowKey: nextRowKey(),
      initialVerdictId: target.verdict_id,
      type: target.type,
      id: target.id,
      name: target.name,
      kind: target.kind,
      verdict_id: target.verdict_id,
    })),
    sources: argument.sources.map((source) => ({
      rowKey: nextRowKey(),
      work_id: source.work_id,
      work_title: source.work_title,
      pages: source.pages,
      passage_id: source.passage_id,
      quote: source.passage ? source.passage.quote || source.passage.title : '',
    })),
  }
}

/** Copy the fields the durable writer keeps. `rowKey` stays in the form. */
export function argumentEditorDraftFromForm(form: ArgumentEditorForm): ArgumentEditorDraft {
  return {
    name: form.name,
    kind: form.kind,
    main_text: form.main_text,
    targets: form.targets.map((row) => ({
      type: row.type,
      id: row.id,
      name: row.name,
      kind: row.kind,
      verdict_id: row.verdict_id,
    })),
    sources: form.sources.map((row) => ({
      work_id: row.work_id,
      work_title: row.work_title,
      pages: row.pages,
      passage_id: row.passage_id,
      quote: row.quote,
    })),
  }
}

export function buildArgumentIndexProjection(input: {
  availability?: ArgumentIndexAvailability
  kind?: string
  items?: unknown
  generation: number
}): ArgumentIndexProjection {
  const availability = input.availability === 'unavailable' ? 'unavailable' : 'ready'
  return {
    availability,
    kind: normalizeArgumentKindFilter(input.kind),
    items: availability === 'ready' ? acceptArgumentIndexItems(input.items) : [],
    generation: input.generation,
  }
}

export function buildArgumentDetailProjection(input: {
  availability?: ArgumentDetailAvailability
  argument?: unknown
  generation: number
}): ArgumentDetailProjection {
  const availability =
    input.availability === 'unavailable' || input.availability === 'not-found'
      ? input.availability
      : 'ready'
  if (availability !== 'ready') {
    return { availability, argument: null, generation: input.generation }
  }
  return {
    availability: 'ready',
    argument: acceptArgumentDetail(input.argument),
    generation: input.generation,
  }
}
