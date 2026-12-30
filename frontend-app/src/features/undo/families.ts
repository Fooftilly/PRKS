import { linkAsMade, removeQueuedLink } from '../projects/undo-link'

/** The changes that can be undone, each through the durable save of its own family. */
export type ChangeKind = 'status' | 'folder' | 'playlist' | 'order' | 'tag' | 'role' | 'member' | 'link'

export interface ChangeScope {
  readonly kind: ChangeKind
  /** The Work, Playlist (`order`), Group (`member`) or link of a Project (`link`). */
  readonly id: string
  /** The Tag (`tag`), Person (`role`, `member`) or Project (`link`). */
  readonly part?: string
  /** `role`: the kind of link. */
  readonly role?: string
}

/** A status, Folder id, Playlist id, order, presence or credit name (`null`: not linked). */
export type ChangeValue = string | boolean | null | readonly string[]

export interface ChangeStep extends ChangeScope {
  readonly before: ChangeValue
  /** `before` is a change of the user that waited to be sent, not the server's value. */
  readonly waiting?: boolean
  readonly after: ChangeValue
  /** The server's revision of `after`: from the answer to the change, or the one it was measured against. */
  readonly revision?: number
  /** What the durable save returned: the operation or operations that carry the change. */
  readonly saved?: unknown
  /** The Tag (`tag`) or `{ person }` (`role`), so that it has a name before the server answers. */
  readonly context?: unknown
  /** `role`: the operation that must reach the server before this step takes the link away. */
  readonly prior?: string
  /** `role`: the place among the links of the file that the link left. */
  readonly place?: number
  /** `playlist`: the order the file left, to give it its place back. */
  readonly order?: readonly string[]
}

export interface QueuedOperation {
  readonly op_id: string
  readonly operation: string
  readonly entity_id: string
  readonly status: string
  readonly base_revision?: number | null
  readonly attempt_count?: number
  /** On an acknowledged row: a refusal that was dealt with. */
  readonly server_result?: unknown
  readonly payload: Readonly<Record<string, unknown>>
  readonly local_context?: { readonly undo?: unknown; readonly order?: unknown } | null
}

export interface Observed {
  readonly value: ChangeValue
  readonly revision: number
}

export interface UndoWrite {
  /** Whether the queue still is what the undo was measured against. */
  readonly holds: (operations: readonly QueuedOperation[]) => boolean
  /** The files around a file that goes back to a Playlist, itself included. */
  readonly order?: readonly string[]
  /** A change of the user comes back that the server never had, so a refusal of it is a conflict. */
  readonly ordinary?: boolean
}

interface Family {
  /** The value a queued operation asks for, or undefined when it is about something else. */
  queued(op: QueuedOperation, scope: ChangeScope): ChangeValue | undefined
  read(scope: ChangeScope, operations: readonly QueuedOperation[]): Promise<Observed | null>
  write(step: ChangeStep, observed: Observed): Promise<unknown>
  /** False: the user changed the record since, and nothing in the queue or the revision shows it. */
  asMade?(step: ChangeStep): Promise<boolean>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function seen(value: ChangeValue | undefined, revision: number | undefined): Observed | null {
  return value === undefined || revision === undefined ? null : { value, revision }
}

const FAMILIES: Readonly<Record<ChangeKind, Family>> = {
  status: {
    queued: (op) => op.operation === 'SET_WORK_METADATA_FIELD' && op.payload.field === 'status'
      ? text(op.payload.value) : undefined,
    async read(scope) {
      const field = await window.prksObservedWorkField?.(scope.id, 'status')
      return seen(field?.value, field?.revision)
    },
    write: async (step, observed) => window.prksSync?.store?.saveWorkMetadataFields?.(
      step.id, { status: step.before }, { status: observed }),
  },
  folder: {
    queued: (op) => op.operation === 'SET_WORK_FOLDER' ? text(op.payload.folder_id) : undefined,
    async read(scope) {
      const held = await window.prksAcknowledgedWorkFolder?.(scope.id)
      return seen(held?.folder_id, held?.revision)
    },
    write: async (step, observed) => window.prksSetWorkFolderDurably?.(
      step.id, text(step.before), { folder_id: text(observed.value), revision: observed.revision }, null),
  },
  playlist: {
    queued: (op) => op.operation === 'SET_WORK_PLAYLIST' ? text(op.payload.playlist_id) : undefined,
    async read(scope) {
      const held = await window.prksAcknowledgedWorkPlaylist?.(scope.id)
      return seen(held?.playlist_id, held?.revision)
    },
    write: async (step, observed) => window.prksSetWorkPlaylistDurably?.(
      step.id, text(step.before), { playlist_id: text(observed.value), revision: observed.revision }, null),
  },
  order: {
    queued: (op) => op.operation === 'REORDER_PLAYLIST_ITEMS' && Array.isArray(op.payload.work_ids)
      ? op.payload.work_ids.map(String) : undefined,
    async read(scope, operations) {
      const held = await window.prksAcknowledgedPlaylistOrder?.(scope.id, operations)
      return seen(held?.work_ids, held?.revision)
    },
    write: async (step, observed) => window.prksReorderPlaylistItemsDurably?.(
      step.id, step.before as readonly string[],
      { work_ids: observed.value as readonly string[], revision: observed.revision }),
  },
  tag: {
    queued(op, scope) {
      if (op.payload.tag_id !== scope.part) return undefined
      if (op.operation === 'ADD_WORK_TAG') return true
      return op.operation === 'REMOVE_WORK_TAG' ? false : undefined
    },
    async read(scope) {
      const options = (await window.prksReadWorkTagOptions?.(scope.id))?.value
      if (!options) return null
      const held = window.prksWorkTagBase?.(options, scope.part ?? '')
      return seen(held?.present, held?.revision)
    },
    write: async (step, observed) => window.prksSync?.store?.coalesceWorkTag?.(
      step.id, step.part ?? '', !!step.before, !!observed.value, observed.revision, step.context),
  },
  role: {
    queued(op, scope) {
      if (op.payload.person_id !== scope.part || op.payload.role_type !== scope.role) return undefined
      if (op.operation === 'REMOVE_WORK_PERSON_ROLE') return null
      return op.operation === 'ADD_WORK_PERSON_ROLE' || op.operation === 'SET_WORK_PERSON_ROLE_CREDIT'
        ? text(op.payload.credit_name) : undefined
    },
    async read(scope) {
      const held = await window.prksWorkPersonRoleBase?.(scope.id, scope.part ?? '', scope.role ?? '')
      return seen(held?.state, held?.revision)
    },
    write: async (step, observed) => window.prksSync?.store?.saveWorkPersonRole?.(
      step.id, { person_id: step.part, role_type: step.role, state: step.before, order_index: step.place },
      { state: observed.value, revision: observed.revision }, step.context ?? null, undefined, step.prior ?? null, !!step.prior),
  },
  member: {
    queued(op, scope) {
      if (op.payload.person_id !== scope.part) return undefined
      if (op.operation === 'ADD_PERSON_GROUP_MEMBER') return true
      return op.operation === 'REMOVE_PERSON_GROUP_MEMBER' ? false : undefined
    },
    async read(scope, operations) {
      const held = await window.prksAcknowledgedPersonGroupMembership?.(scope.id, scope.part ?? '', operations)
      return seen(held?.present, held?.revision)
    },
    write: async (step, observed) => window.prksSetPersonGroupMemberDurably?.(
      step.id, step.part ?? '', !!step.before, { present: !!observed.value, revision: observed.revision }),
  },
  link: {
    queued: (op) => op.operation === 'CREATE_PROJECT_LINK' ? true : op.operation === 'DELETE_PROJECT_LINK' ? false : undefined,
    // The deletion names the revision of a new link itself.
    read: async () => ({ value: false, revision: 0 }),
    write: (step) => removeQueuedLink(step.part ?? '', step.id, text(step.context)),
    asMade: (step) => linkAsMade(step.part ?? '', step.id),
  },
}

const KIND_OF: Readonly<Record<string, ChangeKind>> = {
  SET_WORK_FOLDER: 'folder',
  SET_WORK_PLAYLIST: 'playlist',
  REORDER_PLAYLIST_ITEMS: 'order',
  ADD_WORK_TAG: 'tag',
  REMOVE_WORK_TAG: 'tag',
  ADD_WORK_PERSON_ROLE: 'role',
  REMOVE_WORK_PERSON_ROLE: 'role',
  SET_WORK_PERSON_ROLE_CREDIT: 'role',
  ADD_PERSON_GROUP_MEMBER: 'member',
  REMOVE_PERSON_GROUP_MEMBER: 'member',
  CREATE_PROJECT_LINK: 'link',
  DELETE_PROJECT_LINK: 'link',
}

/** What a queued operation changes, or null when Undo does not know it. */
export function scopeOf(op: QueuedOperation): ChangeScope | null {
  const { payload, entity_id: id } = op
  if (op.operation === 'SET_WORK_METADATA_FIELD') return payload.field === 'status' ? { kind: 'status', id } : null
  const kind = KIND_OF[op.operation]
  if (!kind) return null
  if (kind === 'tag') return { kind, id, part: text(payload.tag_id) }
  if (kind === 'role') return { kind, id, part: text(payload.person_id), role: text(payload.role_type) }
  if (kind === 'link') return { kind, id, part: text(payload.project_id) }
  return kind === 'member' ? { kind, id, part: text(payload.person_id) } : { kind, id }
}

export function sameScope(a: ChangeScope, b: ChangeScope): boolean {
  return a.kind === b.kind && a.id === b.id && a.part === b.part && a.role === b.role
}

export function sameValue(a: ChangeValue, b: ChangeValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((id, at) => id === b[at])
  return a === b
}

/** A change of this scope that still waits in the queue, and the value it asks for. */
export function queuedChange(
  scope: ChangeScope, operations: readonly QueuedOperation[],
): { readonly op: QueuedOperation; readonly value: ChangeValue } | null {
  for (const op of operations) {
    if (op.entity_id !== scope.id || op.status === 'acknowledged') continue
    const value = FAMILIES[scope.kind].queued(op, scope)
    if (value !== undefined) return { op, value }
  }
  return null
}

/** The operation among what a durable save returned that carries the change of this scope. */
export function savedOperation(scope: ChangeScope, saved: unknown): string | undefined {
  for (const op of (Array.isArray(saved) ? saved : [saved]) as (QueuedOperation | null | undefined)[]) {
    const changed = op?.payload ? scopeOf(op) : null
    if (op && changed && sameScope(changed, scope)) return op.op_id
  }
  return undefined
}

export async function stepAsMade(step: ChangeStep): Promise<boolean> {
  return await FAMILIES[step.kind].asMade?.(step) ?? true
}

export function readScope(scope: ChangeScope, operations: readonly QueuedOperation[]): Promise<Observed | null> {
  return FAMILIES[scope.kind].read(scope, operations)
}

/** The durable save starts in this call, so the store takes `how` with it. */
export function writeBack(step: ChangeStep, observed: Observed, how: UndoWrite): Promise<unknown> {
  const store = window.prksSync?.store
  if (!store?.asUndo) return Promise.reject(new Error('The durable queue is not available.'))
  return store.asUndo(() => FAMILIES[step.kind].write(step, observed), how)
}
