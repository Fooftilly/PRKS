import { t } from '../../i18n'
import type { EditStatus } from '../../components/edit-status'
import { hierarchyAround, placeInHierarchy, type Hierarchy } from '../hierarchy'
import { nameFilterKey, nameMatches } from '../name-filter'
import type {
  PersonGroupChildItem,
  PersonGroupDetail,
  PersonGroupIndexItem,
  PersonGroupMemberItem,
  PersonGroupParentItem,
  PersonGroupsAvailability,
} from './types'

export interface PersonGroupsIndexProjection {
  readonly availability: PersonGroupsAvailability
  readonly groups: readonly PersonGroupIndexItem[]
  readonly generation: number
}

/** Why Edit did not open on a group. */
export interface PersonGroupEditNotice extends EditStatus {
  groupId: string
}

export interface PersonGroupDetailProjection {
  readonly availability: PersonGroupsAvailability
  readonly group: PersonGroupDetail | null
  readonly groupId: string
  readonly editing: boolean
  readonly membersEditing: boolean
  readonly editNotice: EditStatus | null
  readonly editorActive: boolean
  readonly generation: number
}

export interface GroupTreeNode {
  readonly id: string
  readonly name: string
  readonly depth: number
  readonly memberCount: number
  readonly childCount: number
  readonly meta: string
  readonly match: boolean
  readonly hasChildren: boolean
  readonly collapsed: boolean
  readonly children: readonly GroupTreeNode[]
}

export interface GroupTreeView {
  readonly nodes: readonly GroupTreeNode[]
  readonly matches: readonly string[]
  readonly emptySearch: boolean
  readonly hasCollapsible: boolean
  readonly allCollapsed: boolean
  readonly collapsibleIds: readonly string[]
}

function text(value: unknown): string {
  return value == null ? '' : String(value)
}

function count(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function personGroupIndexItem(row: unknown): PersonGroupIndexItem | null {
  if (!row || typeof row !== 'object') return null
  const record = row as { id?: unknown; name?: unknown; parent_id?: unknown; member_count?: unknown; child_count?: unknown }
  const id = text(record.id)
  if (!id) return null
  return {
    id,
    name: text(record.name) || t('personGroups.index.fallbackName'),
    parentId: text(record.parent_id),
    memberCount: count(record.member_count),
    childCount: count(record.child_count),
  }
}

function parentOf(value: unknown): PersonGroupParentItem | null {
  if (!value || typeof value !== 'object') return null
  const record = value as { id?: unknown; name?: unknown }
  const id = text(record.id)
  if (!id) return null
  return { id, name: text(record.name) || t('personGroups.index.fallbackName') }
}

function childrenOf(value: unknown): PersonGroupChildItem[] {
  if (!Array.isArray(value)) return []
  return value
    .map((row) => {
      if (!row || typeof row !== 'object') return null
      const record = row as { id?: unknown; name?: unknown }
      const id = text(record.id)
      if (!id) return null
      return { id, name: text(record.name) || t('personGroups.index.fallbackName') }
    })
    .filter((row): row is PersonGroupChildItem => !!row)
}

function membersOf(value: unknown): PersonGroupMemberItem[] {
  if (!Array.isArray(value)) return []
  return value
    .map((row) => {
      if (!row || typeof row !== 'object') return null
      const record = row as { id?: unknown; first_name?: unknown; last_name?: unknown }
      const id = text(record.id)
      if (!id) return null
      const lifespan =
        typeof window.personLifespanDisplay === 'function'
          ? text(window.personLifespanDisplay(record as { birth_date?: string; death_date?: string }))
          : ''
      return {
        id,
        firstName: text(record.first_name),
        lastName: text(record.last_name),
        lifespan,
      }
    })
    .filter((row): row is PersonGroupMemberItem => !!row)
}

export function personGroupDetailFromRow(row: unknown, groupId = ''): PersonGroupDetail | null {
  if (!row || typeof row !== 'object') return null
  const record = row as {
    id?: unknown
    name?: unknown
    description?: unknown
    parent?: unknown
    children?: unknown
    members?: unknown
  }
  const id = text(record.id) || groupId
  if (!id) return null
  return {
    id,
    name: text(record.name) || t('personGroups.index.fallbackName'),
    description: text(record.description),
    parent: parentOf(record.parent),
    children: childrenOf(record.children),
    members: membersOf(record.members),
  }
}

export function buildPersonGroupsIndexProjection(input: {
  availability?: PersonGroupsAvailability
  items?: unknown
  generation?: number
}): PersonGroupsIndexProjection {
  const availability = input.availability === 'unavailable' ? 'unavailable' : 'ready'
  const groups = Array.isArray(input.items)
    ? input.items.map(personGroupIndexItem).filter((row): row is PersonGroupIndexItem => !!row)
    : []
  return {
    availability,
    groups,
    generation: typeof input.generation === 'number' ? input.generation : 0,
  }
}

export function buildPersonGroupDetailProjection(input: {
  availability?: PersonGroupsAvailability
  group?: unknown
  groupId?: string
  editing?: boolean
  membersEditing?: boolean
  editNotice?: PersonGroupEditNotice | null
  editorActive?: boolean
  generation?: number
}): PersonGroupDetailProjection {
  const availability: PersonGroupsAvailability =
    input.availability === 'unavailable' || input.availability === 'not-found' ? input.availability : 'ready'
  const groupId = text(input.groupId)
  const group = availability === 'ready' ? personGroupDetailFromRow(input.group, groupId) : null
  return {
    availability: group || availability !== 'ready' ? availability : 'not-found',
    group,
    groupId: group?.id || groupId,
    editing: input.editing === true && !!group,
    membersEditing: input.membersEditing === true && !!group && input.editing !== true,
    editNotice: group && input.editNotice?.groupId === group.id ? input.editNotice : null,
    editorActive: input.editorActive !== false,
    generation: typeof input.generation === 'number' ? input.generation : 0,
  }
}

function compareName(a: { name: string; id: string }, b: { name: string; id: string }): number {
  const name = window.prksCompareNames(a.name, b.name)
  return name || a.id.localeCompare(b.id)
}

function metaLabel(node: PersonGroupIndexItem): string {
  const bits: string[] = []
  if (node.memberCount) bits.push(t('personGroups.index.members', { count: node.memberCount }))
  if (node.childCount) bits.push(t('personGroups.index.subgroups', { count: node.childCount }))
  return bits.join(' · ')
}

function placeGroups(groups: readonly PersonGroupIndexItem[]): Hierarchy<PersonGroupIndexItem> {
  return placeInHierarchy([...groups].sort(compareName), (group) => group.parentId)
}

export function buildGroupTree(
  groups: readonly PersonGroupIndexItem[],
  query: string,
  expandedIds: ReadonlySet<string>,
): GroupTreeView {
  const q = nameFilterKey(query)
  const matches = q ? groups.filter(group => nameMatches(group.name, q)).map(group => group.id) : []
  const placed = placeGroups(groups)
  const visible = q ? hierarchyAround(matches, placed) : null
  const filtering = visible !== null
  const collapsibleIds = groups.filter((group) => placed.childrenOf.has(group.id)).map((group) => group.id)
  const hasCollapsible = collapsibleIds.length > 0
  const allCollapsed = hasCollapsible && collapsibleIds.every((id) => !expandedIds.has(id))
  if (filtering && visible.size === 0) {
    return { nodes: [], matches, emptySearch: true, hasCollapsible, allCollapsed, collapsibleIds }
  }
  const matchIds = new Set(matches)
  const childrenOf = (parentId: string) =>
    (placed.childrenOf.get(parentId) ?? []).filter((group) => !filtering || visible.has(group.id))

  const renderNode = (node: PersonGroupIndexItem, depth: number): GroupTreeNode => {
    const children = childrenOf(node.id)
    const hasChildren = children.length > 0
    const collapsed = filtering ? false : hasChildren && !expandedIds.has(node.id)
    return {
      id: node.id,
      name: node.name,
      depth,
      memberCount: node.memberCount,
      childCount: node.childCount,
      meta: metaLabel(node),
      match: filtering && matchIds.has(node.id),
      hasChildren,
      collapsed,
      children: hasChildren ? children.map((child) => renderNode(child, depth + 1)) : [],
    }
  }

  const roots = childrenOf('').map((group) => renderNode(group, 0))
  return { nodes: roots, matches, emptySearch: false, hasCollapsible, allCollapsed, collapsibleIds }
}
