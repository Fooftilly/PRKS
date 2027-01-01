/**
 * Typed client for merging one Work into another
 * (`POST /api/works/:id/merge-preview`, `POST /api/works/:id/merge`).
 *
 * A merge is online only: the preview is read from the server and the merge
 * carries its `plan_token`, so the server refuses any plan the user did not
 * see. What a refusal means for the dialog stays with the dialog.
 */
import { PrksApiError, prksApiRequest, prksCoordinatedMutation } from './http'

export type MergeSide = 'source' | 'target'
export type MergeAnswer = MergeSide | 'both'

export interface MergeNamed {
  id: string
  name: string
}

export interface MergePlaced {
  id: string
  title: string
}

export interface MergeFrozenValue {
  manifestation_id: string
  field: 'title' | 'abstract'
  value: string
  target_value: string
  /** Answer `target` to let the Version inherit `target_value`. */
  choice: string
}

export interface MergeShownValue {
  manifestation_id: string
  field: 'title' | 'abstract'
  target_value: string
}

export interface MergeRole {
  person_id: string
  name: string
  role_type: string
}

/** A Work-level citation of the source that equals an earlier one and is dropped. */
export interface MergeCollapsedCitation {
  argument_id: string
  pages: string
}

export interface MergeNoteSide {
  chars: number
  excerpt: string
  /** The whole note. */
  text: string
}

/** What tells a file apart from another one with the same title. */
export interface WorkFacts {
  id: string
  created_at: string
  folder: MergePlaced | null
  /** Null without a PDF, or before PRKS has read it. */
  pages: number | null
  note_words: number
  highlights: number
  other_marks: number
  tags: number
}

export type MergeWork = WorkFacts & { title: string }

export interface MergePaperCopy {
  copy_place: string
  /** yyyy-mm-dd, or '' for a copy that is not borrowed. */
  borrowed_until: string
}

export interface WorkMergePreview {
  source: MergeWork
  target: MergeWork
  plan_token: string
  choices: string[]
  blocked: string[]
  versions: {
    moved: number
    files: number
    version_credits: number
    frozen: MergeFrozenValue[]
    shows_target: MergeShownValue[]
  }
  tags: { added: MergeNamed[]; collapsed: MergeNamed[] }
  roles: { moved: MergeRole[]; collapsed: MergeRole[]; collisions: MergeRole[] }
  citations: { arguments: MergeNamed[]; collapsed: MergeCollapsedCitation[] }
  folder: Record<MergeSide, MergePlaced | null>
  playlist: Record<MergeSide, MergePlaced | null>
  notes: Record<string, Record<MergeSide, MergeNoteSide>>
  status: Record<MergeSide, string>
  author_text: Record<MergeSide, string>
  quote_permission: Record<MergeSide, string>
  paper: Record<MergeSide, MergePaperCopy | null>
  declined_duplicates: number
  imported_items: number
}

export interface WorkMerged {
  work_id: string
  target_work_id: string
  manifestations_moved: number
}

/** What a refusal carries besides its code. */
export interface MergeRefusalDetail {
  plan_token: string | null
  choices: string[]
  /** WORK_MERGED: the id merged away, and the Work at the end of its chain. */
  work_id: string | null
  target_work_id: string | null
  /** MERGE_LINK_NOTE_TOO_LONG: the Research Project with the notes to shorten. */
  project_id: string | null
}

const PREVIEW_ERROR = 'PRKS answered the merge preview in an unexpected shape.'
const MERGE_ERROR = 'PRKS answered the merge in an unexpected shape.'

function invalid(message: string): PrksApiError {
  return new PrksApiError(message, 200, 'invalid_response')
}

type Json = Record<string, unknown>

function record(value: unknown, message: string): Json {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalid(message)
  return value as Json
}

function text(value: unknown, message: string): string {
  if (typeof value !== 'string') throw invalid(message)
  return value
}

function count(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalid(message)
  return value
}

function list<T>(value: unknown, message: string, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw invalid(message)
  return value.map(item)
}

function named(value: unknown): MergeNamed {
  const row = record(value, PREVIEW_ERROR)
  return { id: text(row.id, PREVIEW_ERROR), name: text(row.name, PREVIEW_ERROR) }
}

function placed(value: unknown): MergePlaced | null {
  if (value === null) return null
  const row = record(value, PREVIEW_ERROR)
  return { id: text(row.id, PREVIEW_ERROR), title: text(row.title, PREVIEW_ERROR) }
}

function work(value: unknown): MergePlaced {
  const row = placed(value)
  if (!row) throw invalid(PREVIEW_ERROR)
  return row
}

function sides<T>(value: unknown, item: (entry: unknown) => T): Record<MergeSide, T> {
  const row = record(value, PREVIEW_ERROR)
  return { source: item(row.source), target: item(row.target) }
}

function field(value: unknown): 'title' | 'abstract' {
  if (value !== 'title' && value !== 'abstract') throw invalid(PREVIEW_ERROR)
  return value
}

function role(value: unknown): MergeRole {
  const row = record(value, PREVIEW_ERROR)
  return {
    person_id: text(row.person_id, PREVIEW_ERROR),
    name: text(row.name, PREVIEW_ERROR),
    role_type: text(row.role_type, PREVIEW_ERROR),
  }
}

const strings = (value: unknown) => list(value, PREVIEW_ERROR, (entry) => text(entry, PREVIEW_ERROR))

const FACTS_ERROR = 'PRKS answered with facts about a file it cannot read.'

function facts(payload: unknown): WorkFacts {
  const row = record(payload, FACTS_ERROR)
  return {
    id: text(row.id, FACTS_ERROR),
    created_at: text(row.created_at, FACTS_ERROR),
    folder: row.folder === null ? null : work(row.folder),
    pages: row.pages === null ? null : count(row.pages, FACTS_ERROR),
    note_words: count(row.note_words, FACTS_ERROR),
    highlights: count(row.highlights, FACTS_ERROR),
    other_marks: count(row.other_marks, FACTS_ERROR),
    tags: count(row.tags, FACTS_ERROR),
  }
}

/** The most files one read takes (`WORK_FACTS_MAX` in `backend/api_contract/works.py`). */
export const WORK_FACTS_MAX = 50

export async function readWorkFacts(ids: readonly string[], signal?: AbortSignal): Promise<WorkFacts[]> {
  const answer = await prksApiRequest('/api/works/facts', { method: 'POST', body: JSON.stringify({ work_ids: ids }), signal })
  return list(record(answer, FACTS_ERROR).works, FACTS_ERROR, facts)
}

export function parseWorkMergePreview(payload: unknown): WorkMergePreview {
  const body = record(payload, PREVIEW_ERROR)
  const versions = record(body.versions, PREVIEW_ERROR)
  const tags = record(body.tags, PREVIEW_ERROR)
  const roles = record(body.roles, PREVIEW_ERROR)
  const citations = record(body.citations, PREVIEW_ERROR)
  const notes = record(body.notes, PREVIEW_ERROR)
  const token = text(body.plan_token, PREVIEW_ERROR)
  if (!/^[0-9a-f]{64}$/.test(token)) throw invalid(PREVIEW_ERROR)
  return {
    source: { ...facts(body.source), title: work(body.source).title },
    target: { ...facts(body.target), title: work(body.target).title },
    plan_token: token,
    choices: strings(body.choices),
    blocked: strings(body.blocked),
    versions: {
      moved: count(versions.moved, PREVIEW_ERROR),
      files: count(versions.files, PREVIEW_ERROR),
      version_credits: count(versions.version_credits, PREVIEW_ERROR),
      frozen: list(versions.frozen, PREVIEW_ERROR, (entry) => {
        const row = record(entry, PREVIEW_ERROR)
        return {
          manifestation_id: text(row.manifestation_id, PREVIEW_ERROR),
          field: field(row.field),
          value: text(row.value, PREVIEW_ERROR),
          target_value: text(row.target_value, PREVIEW_ERROR),
          choice: text(row.choice, PREVIEW_ERROR),
        }
      }),
      shows_target: list(versions.shows_target, PREVIEW_ERROR, (entry) => {
        const row = record(entry, PREVIEW_ERROR)
        return {
          manifestation_id: text(row.manifestation_id, PREVIEW_ERROR),
          field: field(row.field),
          target_value: text(row.target_value, PREVIEW_ERROR),
        }
      }),
    },
    tags: {
      added: list(tags.added, PREVIEW_ERROR, named),
      collapsed: list(tags.collapsed, PREVIEW_ERROR, named),
    },
    roles: {
      moved: list(roles.moved, PREVIEW_ERROR, role),
      collapsed: list(roles.collapsed, PREVIEW_ERROR, role),
      collisions: list(roles.collisions, PREVIEW_ERROR, role),
    },
    citations: {
      arguments: list(citations.arguments, PREVIEW_ERROR, named),
      collapsed: list(citations.collapsed, PREVIEW_ERROR, (entry) => {
        const row = record(entry, PREVIEW_ERROR)
        return { argument_id: text(row.argument_id, PREVIEW_ERROR), pages: text(row.pages, PREVIEW_ERROR) }
      }),
    },
    folder: sides(body.folder, placed),
    playlist: sides(body.playlist, placed),
    notes: Object.fromEntries(Object.entries(notes).map(([kind, value]) => [kind, sides(value, (entry) => {
      const row = record(entry, PREVIEW_ERROR)
      return {
        chars: count(row.chars, PREVIEW_ERROR),
        excerpt: text(row.excerpt, PREVIEW_ERROR),
        text: text(row.text, PREVIEW_ERROR),
      }
    })])),
    status: sides(body.status, (entry) => text(entry, PREVIEW_ERROR)),
    author_text: sides(body.author_text, (entry) => text(entry, PREVIEW_ERROR)),
    quote_permission: sides(body.quote_permission, (entry) => text(entry, PREVIEW_ERROR)),
    paper: sides(body.paper, (entry) => {
      if (entry === null) return null
      const row = record(entry, PREVIEW_ERROR)
      return { copy_place: text(row.copy_place, PREVIEW_ERROR), borrowed_until: text(row.borrowed_until, PREVIEW_ERROR) }
    }),
    declined_duplicates: count(body.declined_duplicates, PREVIEW_ERROR),
    imported_items: count(body.imported_items, PREVIEW_ERROR),
  }
}

export function parseWorkMerged(payload: unknown): WorkMerged {
  const body = record(payload, MERGE_ERROR)
  return {
    work_id: text(body.work_id, MERGE_ERROR),
    target_work_id: text(body.target_work_id, MERGE_ERROR),
    manifestations_moved: count(body.manifestations_moved, MERGE_ERROR),
  }
}

export function readMergeRefusal(payload: unknown): MergeRefusalDetail {
  const body = payload != null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Json : {}
  return {
    plan_token: typeof body.plan_token === 'string' ? body.plan_token : null,
    choices: Array.isArray(body.choices) ? body.choices.filter((entry): entry is string => typeof entry === 'string') : [],
    work_id: typeof body.work_id === 'string' ? body.work_id : null,
    target_work_id: typeof body.target_work_id === 'string' ? body.target_work_id : null,
    project_id: typeof body.project_id === 'string' ? body.project_id : null,
  }
}

/** A refusal's detail, or an empty one. */
export function mergeRefusal(error: unknown): MergeRefusalDetail {
  return error instanceof PrksApiError && error.detail
    ? error.detail as MergeRefusalDetail
    : { plan_token: null, choices: [], work_id: null, target_work_id: null, project_id: null }
}

function postOnce(path: string, body: unknown, requestKey?: string): Promise<unknown> {
  return prksCoordinatedMutation(path, { body: JSON.stringify(body), readError: readMergeRefusal, requestKey })
}

function mergePath(sourceId: string, action: 'merge-preview' | 'merge'): string {
  return `/api/works/${encodeURIComponent(sourceId)}/${action}`
}

export async function previewWorkMerge(sourceId: string, targetId: string): Promise<WorkMergePreview> {
  return parseWorkMergePreview(await postOnce(mergePath(sourceId, 'merge-preview'), { target_work_id: targetId }))
}

export async function mergeWork(
  sourceId: string,
  targetId: string,
  planToken: string,
  choices: Record<string, MergeAnswer>,
  attemptId: string,
): Promise<WorkMerged> {
  return parseWorkMerged(await postOnce(mergePath(sourceId, 'merge'), {
    target_work_id: targetId, plan_token: planToken, choices,
  }, attemptId))
}
