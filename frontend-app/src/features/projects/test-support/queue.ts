import { vi } from 'vitest'
import * as reconcile from '../../../sync/reconcile-entry'
import localStore from '../../../../../frontend/js/local-store.js?raw'
import projectState from '../../../../../frontend/js/project-state.js?raw'

export interface QueuedOperation {
  op_id: string
  operation: string
  entity_type: string
  entity_id: string
  status: string
  sequence: number
  payload: Record<string, unknown>
  base_revision: number | null
  local_context: Record<string, unknown> | null
  server_result: Record<string, unknown> | null
  attempt_count: number
  created_at: string
}

/** Publishes the real Research Project overlays on `window`, as the page's script does. */
export function installProjectState(): void {
  ;(window as unknown as { prksSyncReconcile: typeof reconcile }).prksSyncReconcile = reconcile
  ;(0, eval)(projectState)
}

type FieldReading = (kind: string, field: string, value: unknown) => string | null
let fieldReading: FieldReading | null = null

/** The field rule of the real durable store. */
function realFieldReading(): FieldReading {
  if (!fieldReading) {
    new Function(localStore)()
    const create = (window as unknown as {
      createPrksLocalStore(deps: object): { projectFieldReading: FieldReading }
    }).createPrksLocalStore
    fieldReading = create({ dbName: 'prks-local-v2:field-rules', indexedDB: null }).projectFieldReading
  }
  return fieldReading
}

const KIND = {
  project: { type: 'project', create: 'CREATE_PROJECT', set: 'SET_PROJECT_FIELDS', remove: 'DELETE_PROJECT' },
  question: {
    type: 'project-question',
    create: 'CREATE_PROJECT_QUESTION',
    set: 'SET_PROJECT_QUESTION_FIELDS',
    remove: 'DELETE_PROJECT_QUESTION',
  },
  link: { type: 'project-link', create: 'CREATE_PROJECT_LINK', set: 'SET_PROJECT_LINK_FIELDS', remove: 'DELETE_PROJECT_LINK' },
} as const

/**
 * A durable queue held in memory, with the Research Project writers of
 * `local-store.js` and the events of `sync-runtime.js`. The test plays the
 * server: it acknowledges or refuses each operation.
 */
export function fakeQueue() {
  installProjectState()
  const rows: QueuedOperation[] = []
  const listeners = new Set<(event?: unknown) => void>()
  let made = 0
  const emit = (event?: unknown) => [...listeners].forEach((listener) => listener(event))
  const add = (
    operation: string,
    entityType: string,
    entityId: string,
    payload: Record<string, unknown>,
    baseRevision: number | null = null,
    context: Record<string, unknown> | null = null,
  ): QueuedOperation => {
    made += 1
    const op: QueuedOperation = {
      op_id: `op-${made}`, operation, entity_type: entityType, entity_id: entityId, status: 'pending', sequence: made,
      payload, base_revision: baseRevision, local_context: context, server_result: null, attempt_count: 0,
      created_at: '2026-12-07T00:00:00.000Z',
    }
    rows.push(op)
    return op
  }
  const scoped = (kind: keyof typeof KIND, projectId: string, payload: Record<string, unknown>) =>
    kind === 'project' ? payload : { project_id: projectId, ...payload }
  const store = {
    listOperations: async () => rows.map((row) => ({ ...row })),
    projectFieldReading: (kind: string, field: string, value: unknown) => realFieldReading()(kind, field, value),
    asUndo: <T>(write: () => T, how: { holds: (operations: readonly QueuedOperation[]) => boolean }): T => {
      if (!how.holds(rows)) throw Object.assign(new Error('superseded'), { prksLocalStoreCode: 'superseded' })
      return write()
    },
    createProject: async (fields: Record<string, unknown>) =>
      add('CREATE_PROJECT', 'project', `RP-NEW-${made + 1}`, {
        title: '', purpose: '', description: '', scope: '', state: 'active', ...fields,
      }),
    createProjectQuestion: async (projectId: string, fields: Record<string, unknown>) =>
      add('CREATE_PROJECT_QUESTION', 'project-question', `RQ-NEW-${made + 1}`, {
        project_id: projectId, parent_question_id: null, statement: '', notes: '', state: 'open', resolution: '',
        kind: 'question', ...fields,
      }),
    saveProjectRecord: async (
      kind: keyof typeof KIND,
      projectId: string,
      entityId: string,
      changes: Record<string, unknown>,
      baseRevision: number,
    ) => {
      const held = rows.find((row) => row.operation === KIND[kind].set && row.entity_id === entityId)
      if (held && (held.status !== 'pending' || held.attempt_count)) {
        throw Object.assign(new Error('This record is syncing or needs resolution.'), { prksLocalStoreCode: 'scope_busy' })
      }
      if (held) {
        held.payload = { ...held.payload, fields: { ...(held.payload.fields as object), ...changes } }
        return held
      }
      return add(KIND[kind].set, KIND[kind].type, entityId, scoped(kind, projectId, { fields: changes }), baseRevision)
    },
    moveProjectQuestion: async (projectId: string, questionId: string, after: string | null, kind: string | null) =>
      add('MOVE_PROJECT_QUESTION', 'project-question', questionId, { project_id: projectId, after_question_id: after, kind }),
    moveProjectLinks: async (
      moves: readonly { project_id: string; link_id: string; passage_id: string; context: Record<string, unknown> }[],
    ) => moves.map((move) => add('MOVE_PROJECT_LINK', 'project-link', move.link_id,
      { project_id: move.project_id, passage_id: move.passage_id }, null, move.context)),
    createProjectLink: async (projectId: string, link: Record<string, unknown>, context: Record<string, unknown>) =>
      add('CREATE_PROJECT_LINK', 'project-link', `RL-NEW-${made + 1}`, {
        project_id: projectId, question_id: null, role: 'related', locator: '', note: '', ...link,
      }, null, context),
    createProjectLinks: async (
      projectId: string, links: readonly { link: Record<string, unknown>; context: Record<string, unknown> }[],
    ) => links.map(({ link, context }) => add('CREATE_PROJECT_LINK', 'project-link', `RL-NEW-${made + 1}`, {
      project_id: projectId, question_id: null, role: 'related', locator: '', note: '', ...link,
    }, null, context)),
    createPassageWithProjectLink: async (
      capture: Record<string, unknown>,
      projectId: string,
      link: Record<string, unknown>,
      context: Record<string, unknown>,
    ) => {
      const passage = add('CREATE_PASSAGE', 'passage', `PS-NEW-${made + 1}`, { ...capture })
      return {
        passage,
        link: add('CREATE_PROJECT_LINK', 'project-link', `RL-NEW-${made + 1}`, {
          project_id: projectId, question_id: null, role: 'related', locator: '', note: '', ...link,
          target: { type: 'passage', id: passage.entity_id },
        }, null, context),
      }
    },
    deleteProjectRecord: async (kind: keyof typeof KIND, projectId: string, entityId: string, label: string,
      base: number | null = null) => {
      const creation = rows.find((row) => row.operation === KIND[kind].create && row.entity_id === entityId)
      if (creation && !creation.attempt_count) {
        rows.splice(rows.indexOf(creation), 1)
        return null
      }
      return add(KIND[kind].remove, KIND[kind].type, entityId, scoped(kind, projectId, {}), base, { label })
    },
    resolveConflict: async (opId: string, apply: boolean) => {
      const at = rows.findIndex((row) => row.op_id === opId)
      const [row] = rows.splice(at, 1)
      return apply
        ? add(row.operation, row.entity_type, row.entity_id, row.payload, Number(row.server_result?.current_revision))
        : null
    },
  }
  const changed = vi.fn(() => emit())
  /** The offline runtime's discard, which the sync runtime asks first. */
  const discardOperation = vi.fn((_op: unknown): void => undefined)
  const resolveConflict = async (op: unknown, choice: 'apply' | 'discard' | 'adopted') => {
    if (choice === 'discard') discardOperation(op)
    await store.resolveConflict((op as { op_id: string }).op_id, choice === 'apply')
    changed()
  }
  window.prksSync = {
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    store,
    changed,
    resolveConflict,
  }
  return {
    rows,
    store,
    changed,
    discardOperation,
    emit,
    /** The newest queued operation of `operation`. */
    last(operation: string): QueuedOperation {
      const found = [...rows].reverse().find((row) => row.operation === operation)
      if (!found) throw new Error(`no ${operation} queued`)
      return found
    },
    /** The server applied `op`: sync tells the page, then drops the operation. */
    acknowledge(op: QueuedOperation, answer: Record<string, unknown> = {}): void {
      op.status = 'acknowledged'
      emit({ acknowledged: { code: 'ACKNOWLEDGED', changed: true, ...answer }, operation: op.operation, op: { ...op } })
      rows.splice(rows.indexOf(op), 1)
    },
    /** The server refused `op`: it stays queued as a conflict. */
    refuse(op: QueuedOperation, result: Record<string, unknown>): void {
      op.status = 'conflict'
      op.server_result = result
      op.attempt_count = 1
      emit({ refused: { ...op } })
    },
  }
}
