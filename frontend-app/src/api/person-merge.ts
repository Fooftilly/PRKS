/**
 * Typed client for merging one Person into another
 * (`POST /api/persons/:id/merge-preview`, `POST /api/persons/:id/merge`).
 *
 * A merge is online only: the preview is read from the server and the merge
 * carries its `plan_token`, so the server refuses any plan the user did not
 * see.
 */
import { PrksApiError, prksCoordinatedMutation } from './http'

export interface MergePersonRef {
  id: string
  name: string
  aliases: string
}

export interface MergeGroupRef {
  id: string
  name: string
}

export interface MergeFieldValue {
  field: string
  value: string
}

export interface MergeDroppedValue extends MergeFieldValue {
  kept: string
}

export interface PersonMergePreview {
  source: MergePersonRef
  target: MergePersonRef
  plan_token: string
  credits: { moved: number; shared: number; works: number }
  groups: { added: MergeGroupRef[]; shared: MergeGroupRef[] }
  aliases: { added: string[]; after: string }
  fields: { filled: MergeFieldValue[]; dropped: MergeDroppedValue[] }
  drafts: number
  /** An uploaded portrait of the source: the target takes it, or keeps its own. */
  portrait: 'none' | 'moved' | 'dropped'
}

export interface PersonMerged {
  person_id: string
  target_person_id: string
  credits_moved: number
}

/** What a refusal carries besides its code. */
export interface PersonMergeRefusal {
  plan_token: string | null
  /** PERSON_MERGED: the id merged away, and the Person at the end of its chain. */
  person_id: string | null
  target_person_id: string | null
  /** MERGE_LINK_NOTE_TOO_LONG: the Research Project with the notes to shorten. */
  project_id: string | null
}

const PREVIEW_ERROR = 'PRKS answered the merge preview in an unexpected shape.'
const MERGE_ERROR = 'PRKS answered the merge in an unexpected shape.'

type Json = Record<string, unknown>

function invalid(message: string): PrksApiError {
  return new PrksApiError(message, 200, 'invalid_response')
}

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

function list<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw invalid(PREVIEW_ERROR)
  return value.map(item)
}

function person(value: unknown): MergePersonRef {
  const row = record(value, PREVIEW_ERROR)
  return { id: text(row.id, PREVIEW_ERROR), name: text(row.name, PREVIEW_ERROR), aliases: text(row.aliases, PREVIEW_ERROR) }
}

function group(value: unknown): MergeGroupRef {
  const row = record(value, PREVIEW_ERROR)
  return { id: text(row.id, PREVIEW_ERROR), name: text(row.name, PREVIEW_ERROR) }
}

function filled(value: unknown): MergeFieldValue {
  const row = record(value, PREVIEW_ERROR)
  return { field: text(row.field, PREVIEW_ERROR), value: text(row.value, PREVIEW_ERROR) }
}

function portrait(value: unknown): PersonMergePreview['portrait'] {
  if (value !== 'none' && value !== 'moved' && value !== 'dropped') throw new Error(PREVIEW_ERROR)
  return value
}

function dropped(value: unknown): MergeDroppedValue {
  const row = record(value, PREVIEW_ERROR)
  return { ...filled(row), kept: text(row.kept, PREVIEW_ERROR) }
}

export function parsePersonMergePreview(payload: unknown): PersonMergePreview {
  const body = record(payload, PREVIEW_ERROR)
  const credits = record(body.credits, PREVIEW_ERROR)
  const groups = record(body.groups, PREVIEW_ERROR)
  const aliases = record(body.aliases, PREVIEW_ERROR)
  const fields = record(body.fields, PREVIEW_ERROR)
  const token = text(body.plan_token, PREVIEW_ERROR)
  if (!/^[0-9a-f]{64}$/.test(token)) throw invalid(PREVIEW_ERROR)
  return {
    source: person(body.source),
    target: person(body.target),
    plan_token: token,
    credits: {
      moved: count(credits.moved, PREVIEW_ERROR),
      shared: count(credits.shared, PREVIEW_ERROR),
      works: count(credits.works, PREVIEW_ERROR),
    },
    groups: { added: list(groups.added, group), shared: list(groups.shared, group) },
    aliases: {
      added: list(aliases.added, (entry) => text(entry, PREVIEW_ERROR)),
      after: text(aliases.after, PREVIEW_ERROR),
    },
    fields: { filled: list(fields.filled, filled), dropped: list(fields.dropped, dropped) },
    drafts: count(body.drafts, PREVIEW_ERROR),
    portrait: portrait(body.portrait),
  }
}

export function parsePersonMerged(payload: unknown): PersonMerged {
  const body = record(payload, MERGE_ERROR)
  return {
    person_id: text(body.person_id, MERGE_ERROR),
    target_person_id: text(body.target_person_id, MERGE_ERROR),
    credits_moved: count(body.credits_moved, MERGE_ERROR),
  }
}

export function readPersonMergeRefusal(payload: unknown): PersonMergeRefusal {
  const body = payload != null && typeof payload === 'object' && !Array.isArray(payload) ? payload as Json : {}
  return {
    plan_token: typeof body.plan_token === 'string' ? body.plan_token : null,
    person_id: typeof body.person_id === 'string' ? body.person_id : null,
    target_person_id: typeof body.target_person_id === 'string' ? body.target_person_id : null,
    project_id: typeof body.project_id === 'string' ? body.project_id : null,
  }
}

/** A refusal's detail, or an empty one. */
export function personMergeRefusal(error: unknown): PersonMergeRefusal {
  return error instanceof PrksApiError && error.detail
    ? error.detail as PersonMergeRefusal
    : { plan_token: null, person_id: null, target_person_id: null, project_id: null }
}

function postOnce(path: string, body: unknown, requestKey?: string): Promise<unknown> {
  return prksCoordinatedMutation(path, { body: JSON.stringify(body), readError: readPersonMergeRefusal, requestKey })
}

function mergePath(sourceId: string, action: 'merge-preview' | 'merge'): string {
  return `/api/persons/${encodeURIComponent(sourceId)}/${action}`
}

export async function previewPersonMerge(sourceId: string, targetId: string): Promise<PersonMergePreview> {
  return parsePersonMergePreview(await postOnce(mergePath(sourceId, 'merge-preview'), { target_person_id: targetId }))
}

export async function mergePerson(
  sourceId: string,
  targetId: string,
  planToken: string,
  attemptId: string,
): Promise<PersonMerged> {
  return parsePersonMerged(await postOnce(mergePath(sourceId, 'merge'), {
    target_person_id: targetId, plan_token: planToken,
  }, attemptId))
}
