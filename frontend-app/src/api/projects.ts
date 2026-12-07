/**
 * Typed client for the connection-required Research Projects family (#315).
 * Transport types come from docs/api/openapi.json; runtime parsers still
 * check each answer. This module does not own query caching.
 *
 * Creates are keyed requests: the caller passes one request key per user
 * action, so a resend of the same action never creates twice.
 */
import { PrksApiError, prksApiRequest } from './http'
import { PRKS_REQUEST_KEY_HEADER } from './request-id'
import type {
  LinkTarget,
  ProjectDetail,
  ProjectLink,
  ProjectQuestion,
  ProjectReference,
  ProjectSummary,
} from './generated/openapi'

export type { LinkTarget, ProjectDetail, ProjectLink, ProjectQuestion, ProjectReference, ProjectSummary }

export const PROJECT_STATES = ['active', 'paused', 'completed', 'archived'] as const
export const QUESTION_KINDS = ['question', 'open_problem'] as const
export const QUESTION_STATES = ['open', 'partly_answered', 'resolved', 'deferred'] as const
export const LINK_ROLES = ['related', 'supports', 'contrary', 'answer'] as const
export const LINK_TARGET_TYPES = ['work', 'person', 'concept', 'position', 'argument', 'question'] as const

export type ProjectState = (typeof PROJECT_STATES)[number]
export type QuestionKind = (typeof QUESTION_KINDS)[number]
export type QuestionState = (typeof QUESTION_STATES)[number]
export type LinkRole = (typeof LINK_ROLES)[number]
export type LinkTargetType = (typeof LINK_TARGET_TYPES)[number]

/** The refusal code of an edit whose `base_revision` is no longer current. */
export const PROJECT_REVISION_CONFLICT = 'revision_conflict'

export interface ProjectFields {
  title?: string
  purpose?: string
  description?: string
  scope?: string
  state?: ProjectState
}

export interface QuestionFields {
  statement?: string
  kind?: QuestionKind
  notes?: string
  state?: QuestionState
  resolution?: string
  parent_question_id?: string | null
}

export interface LinkInput {
  target: { type: LinkTargetType; id: string }
  question_id?: string | null
  role?: LinkRole
  locator?: string
  note?: string
}

export interface LinkFields {
  role?: LinkRole
  locator?: string
  note?: string
}

const ANSWER_ERROR = 'PRKS answered the Research Project request in an unexpected shape.'

type Json = Record<string, unknown>

function invalid(): PrksApiError {
  return new PrksApiError(ANSWER_ERROR, 200, 'invalid_response')
}

function record(value: unknown): Json {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Json
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw invalid()
  return value
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value)
}

function optionalText(value: unknown): string | null {
  return value === undefined || value === null ? null : text(value)
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid()
  return value
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw invalid()
  return value as T
}

function list<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw invalid()
  return value.map(item)
}

export function parseProjectSummary(payload: unknown): ProjectSummary {
  const r = record(payload)
  return {
    id: text(r.id),
    title: text(r.title),
    purpose: text(r.purpose),
    state: oneOf(r.state, PROJECT_STATES),
    revision: count(r.revision),
    question_count: count(r.question_count),
    open_question_count: count(r.open_question_count),
    open_problem_count: count(r.open_problem_count),
    link_count: count(r.link_count),
    created_at: text(r.created_at),
    updated_at: text(r.updated_at),
  }
}

function parseQuestion(payload: unknown): ProjectQuestion {
  const r = record(payload)
  return {
    id: text(r.id),
    parent_question_id: nullableText(r.parent_question_id),
    kind: oneOf(r.kind, QUESTION_KINDS),
    statement: text(r.statement),
    notes: text(r.notes),
    state: oneOf(r.state, QUESTION_STATES),
    resolution: text(r.resolution),
    order_index: count(r.order_index),
    revision: count(r.revision),
    created_at: text(r.created_at),
    updated_at: text(r.updated_at),
  }
}

function parseTarget(payload: unknown): LinkTarget {
  const r = record(payload)
  return {
    type: oneOf(r.type, LINK_TARGET_TYPES),
    id: text(r.id),
    label: text(r.label),
    kind: optionalText(r.kind),
    project_id: optionalText(r.project_id),
    project_title: optionalText(r.project_title),
  }
}

function parseLink(payload: unknown): ProjectLink {
  const r = record(payload)
  return {
    id: text(r.id),
    question_id: nullableText(r.question_id),
    role: oneOf(r.role, LINK_ROLES),
    target: parseTarget(r.target),
    locator: text(r.locator),
    note: text(r.note),
    revision: count(r.revision),
    created_at: text(r.created_at),
    updated_at: text(r.updated_at),
  }
}

export function parseProjectDetail(payload: unknown): ProjectDetail {
  const r = record(payload)
  return {
    id: text(r.id),
    title: text(r.title),
    purpose: text(r.purpose),
    description: text(r.description),
    scope: text(r.scope),
    state: oneOf(r.state, PROJECT_STATES),
    revision: count(r.revision),
    created_at: text(r.created_at),
    updated_at: text(r.updated_at),
    questions: list(r.questions, parseQuestion),
    links: list(r.links, parseLink),
  }
}

function parseReference(payload: unknown): ProjectReference {
  const r = record(payload)
  return {
    link_id: text(r.link_id),
    role: oneOf(r.role, LINK_ROLES),
    question_id: nullableText(r.question_id),
    question_statement: nullableText(r.question_statement),
    question_kind: r.question_kind === null ? null : oneOf(r.question_kind, QUESTION_KINDS),
    project_id: text(r.project_id),
    project_title: text(r.project_title),
    project_state: oneOf(r.project_state, PROJECT_STATES),
  }
}

function projectPath(projectId: string, rest = ''): string {
  return `/api/projects/${encodeURIComponent(projectId)}${rest}`
}

function json(body: unknown): string {
  return JSON.stringify(body)
}

function keyed(requestKey: string): Record<string, string> {
  return { [PRKS_REQUEST_KEY_HEADER]: requestKey }
}

export async function listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
  return list(await prksApiRequest('/api/projects', { signal }), parseProjectSummary)
}

/** One Project, or `null` when the server has none with that id. */
export async function getProject(projectId: string, signal?: AbortSignal): Promise<ProjectDetail | null> {
  try {
    return parseProjectDetail(await prksApiRequest(projectPath(projectId), { signal }))
  } catch (err) {
    if (err instanceof PrksApiError && err.status === 404) return null
    throw err
  }
}

export async function listProjectReferences(
  targetType: LinkTargetType,
  targetId: string,
  signal?: AbortSignal,
): Promise<ProjectReference[]> {
  const payload = await prksApiRequest('/api/projects/references', {
    signal,
    query: { type: targetType, id: targetId },
  })
  return list(payload, parseReference)
}

export async function createProject(fields: ProjectFields & { title: string }, requestKey: string): Promise<ProjectDetail> {
  const payload = await prksApiRequest('/api/projects', {
    method: 'POST', body: json(fields), headers: keyed(requestKey),
  })
  return parseProjectDetail(payload)
}

/** Rejects with a 409 {@link PROJECT_REVISION_CONFLICT} when the Project changed since `baseRevision`. */
export async function updateProject(projectId: string, fields: ProjectFields, baseRevision: number): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId), {
    method: 'PATCH', body: json({ base_revision: baseRevision, ...fields }),
  })
  return parseProjectDetail(payload)
}

export async function deleteProject(projectId: string): Promise<void> {
  const r = record(await prksApiRequest(projectPath(projectId), { method: 'DELETE' }))
  if (r.status !== 'deleted') throw invalid()
}

export async function createQuestion(
  projectId: string,
  fields: QuestionFields & { statement: string },
  requestKey: string,
): Promise<ProjectQuestion> {
  const payload = await prksApiRequest(projectPath(projectId, '/questions'), {
    method: 'POST', body: json(fields), headers: keyed(requestKey),
  })
  return parseQuestion(payload)
}

export async function updateQuestion(
  projectId: string,
  questionId: string,
  fields: QuestionFields,
  baseRevision: number,
): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, `/questions/${encodeURIComponent(questionId)}`), {
    method: 'PATCH', body: json({ base_revision: baseRevision, ...fields }),
  })
  return parseProjectDetail(payload)
}

/**
 * Orders the questions under `list.parentId` (null: the top level), only those of `list.kind` when given.
 * `baseQuestionIds` is that list as the page showed it; the server refuses `order_changed` when it changed since.
 */
export async function reorderQuestions(
  projectId: string,
  list: { parentId: string | null; kind: QuestionKind | null },
  questionIds: readonly string[],
  baseQuestionIds: readonly string[],
): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, '/questions/order'), {
    method: 'PUT',
    body: json({
      parent_question_id: list.parentId,
      kind: list.kind,
      question_ids: questionIds,
      base_question_ids: baseQuestionIds,
    }),
  })
  return parseProjectDetail(payload)
}

export async function deleteQuestion(projectId: string, questionId: string): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, `/questions/${encodeURIComponent(questionId)}`), {
    method: 'DELETE',
  })
  return parseProjectDetail(payload)
}

export async function addLink(projectId: string, input: LinkInput): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, '/links'), { method: 'POST', body: json(input) })
  return parseProjectDetail(payload)
}

export async function updateLink(
  projectId: string,
  linkId: string,
  fields: LinkFields,
  baseRevision: number,
): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, `/links/${encodeURIComponent(linkId)}`), {
    method: 'PATCH', body: json({ base_revision: baseRevision, ...fields }),
  })
  return parseProjectDetail(payload)
}

export async function deleteLink(projectId: string, linkId: string): Promise<ProjectDetail> {
  const payload = await prksApiRequest(projectPath(projectId, `/links/${encodeURIComponent(linkId)}`), {
    method: 'DELETE',
  })
  return parseProjectDetail(payload)
}
