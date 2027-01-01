import { parseRoute } from '../../routing/route-model'

/** The fields of a durable operation this notice reads. */
export interface RefusedOperation {
  readonly op_id: string
  readonly operation: string
  readonly entity_id: string
  readonly status: string
  readonly payload?: Readonly<Record<string, unknown>> | null
  readonly server_result?: Readonly<Record<string, unknown>> | null
}

interface Family {
  readonly create?: string
  readonly remove?: string
  /** Index routes show every refusal of the family. */
  readonly index: readonly string[]
  /** Detail route and the param that names its entity. */
  readonly detail?: readonly [string, string]
  /** A detail page also shows refused creates placed inside it. */
  readonly nests?: boolean
  /** The operations whose refused edits the pages show. */
  readonly edits?: readonly string[]
  /** The operations that place the entity in another one. */
  readonly moves?: readonly string[]
}

const FAMILIES: readonly Family[] = [
  { index: [], detail: ['work', 'workId'], moves: ['SET_WORK_FOLDER', 'SET_WORK_PLAYLIST'] },
  { create: 'CREATE_FOLDER', remove: 'DELETE_FOLDER', index: ['folders'], detail: ['folder-detail', 'folderId'], nests: true },
  { create: 'CREATE_PERSON', remove: 'DELETE_PERSON', index: ['people', 'people-role'], detail: ['person', 'personId'] },
  {
    create: 'CREATE_PERSON_GROUP',
    remove: 'DELETE_PERSON_GROUP',
    index: ['people-groups'],
    detail: ['person-group-detail', 'groupId'],
    nests: true,
    edits: ['SET_PERSON_GROUP_FIELD'],
  },
  { create: 'CREATE_PLAYLIST', remove: 'DELETE_PLAYLIST', index: ['playlists'], detail: ['playlist-detail', 'playlistId'] },
  { create: 'CREATE_TAG', remove: 'DELETE_TAG', index: ['tags'], edits: ['SET_TAG_FIELD'] },
  {
    create: 'CREATE_CONCEPT',
    remove: 'DELETE_CONCEPT',
    index: ['concepts'],
    detail: ['concept-detail', 'conceptId'],
    edits: ['SET_CONCEPT_IDENTITY', 'SET_CONCEPT_PARENTS'],
  },
  { create: 'CREATE_POSITION', remove: 'DELETE_POSITION', index: ['positions'], detail: ['position-detail', 'positionId'] },
  { create: 'CREATE_ARGUMENT', remove: 'DELETE_ARGUMENT', index: ['arguments'], detail: ['argument-detail', 'argumentId'] },
  {
    create: 'CREATE_NOTE',
    remove: 'DELETE_NOTE',
    index: ['notes'],
    detail: ['note-detail', 'noteId'],
    edits: ['SET_NOTE_FIELD'],
  },
  // A Project page lists every refused change of its Project itself.
  { create: 'CREATE_PROJECT', remove: 'DELETE_PROJECT', index: ['projects'] },
]

function windowRefusedEdit(op: RefusedOperation): boolean {
  const rule = typeof window === 'undefined' ? undefined : window.prksRefusedEdit
  return typeof rule === 'function' && rule(op)
}

/**
 * The refused creates, deletes, edits and moves a page must name: those of the
 * family the route lists, or of the one entity it shows. Order is the queue's
 * order.
 */
export function refusedForRoute(
  hash: string,
  operations: readonly RefusedOperation[],
  refusedEdit: (op: RefusedOperation) => boolean = windowRefusedEdit,
): RefusedOperation[] {
  const route = parseRoute(hash)
  const family = FAMILIES.find((f) => f.index.includes(route.name) || f.detail?.[0] === route.name)
  if (!family) return []
  const params = route.params as Readonly<Record<string, unknown>>
  const id = family.detail?.[0] === route.name ? String(params[family.detail[1]] ?? '') : null
  return operations.filter((op) => {
    if (!op || op.status !== 'conflict') return false
    const edit = !!family.edits?.includes(op.operation) && refusedEdit(op)
    const known = op.operation === family.create || op.operation === family.remove || !!family.moves?.includes(op.operation)
    if (!known && !edit) return false
    if (id === null || op.entity_id === id) return true
    return !!family.nests && op.operation === family.create && op.payload?.parent_id === id
  })
}
