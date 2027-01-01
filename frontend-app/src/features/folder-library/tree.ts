import { t } from '../../i18n'
import { hierarchyAround, placeInHierarchy, type Hierarchy } from '../hierarchy'
import { lookOf } from '../looks/looks'
import { nameMatches, similarNames } from '../name-filter'
import { addCounts, shelfOf, type Shelf, type StatusCounts } from './shelf'
import type { FolderRow } from './types'

/** One visible folder-tree row. Children are indexed once per build. */
export interface FolderTreeNode {
  readonly id: string
  readonly title: string
  readonly depth: number
  readonly meta: string
  readonly color: string
  readonly symbol: string
  readonly match: boolean
  readonly selected: boolean
  readonly hasChildren: boolean
  readonly collapsed: boolean
  readonly childCount: number
  readonly workCount: number
  readonly shelf?: FolderShelf | null
  readonly children: readonly FolderTreeNode[]
}

export interface FolderShelf extends Shelf {
  /** The folder has only subfolders: these are the files below it. */
  readonly below: boolean
}

export interface FolderTreeView {
  readonly nodes: readonly FolderTreeNode[]
  readonly empty: boolean
  readonly emptySearch: boolean
  /** No title holds the query: the rows are Folders with a title close to it. */
  readonly similar: boolean
  readonly matchCount: number
  readonly hasCollapsible: boolean
  /** Stored expand set, independent of a filter that forces branches open. */
  readonly allCollapsed: boolean
  readonly collapsibleIds: readonly string[]
}

export interface FolderTreeBuildOptions {
  readonly shelves?: boolean
  readonly selectedId?: string | null
}

export interface GlancePart {
  readonly text: string
  readonly href?: string
}

function compareTitle(a: FolderRow, b: FolderRow): number {
  return window.prksCompareNames(a.title, b.title)
}

export function folderTreeMetaLabel(workCount: number, childCount: number): string {
  const bits: string[] = []
  if (workCount) bits.push(t('folders.tree.files', { count: workCount }))
  if (childCount) bits.push(t('folders.tree.subfolders', { count: childCount }))
  return bits.join(' · ')
}

/** Folders under the parent each is shown under, siblings by title. */
function placeFolders(folders: readonly FolderRow[]): Hierarchy<FolderRow> {
  return placeInHierarchy([...folders].sort(compareTitle), (folder) => String(folder.parent_id || ''))
}

/** Folders whose title holds the query; null means no filter. */
function titleMatches(folders: readonly FolderRow[], query: string): FolderRow[] | null {
  if (!query.trim()) return null
  return folders.filter((folder) => nameMatches(String(folder.title || ''), query))
}

export function buildFolderTree(
  folders: readonly FolderRow[],
  query: string,
  expandedIds: ReadonlySet<string>,
  options: FolderTreeBuildOptions = {},
): FolderTreeView {
  const placed = placeFolders(folders)
  const titled = titleMatches(folders, query)
  const similar = titled?.length === 0
  const matches = similar ? similarNames(folders, query, (folder) => [String(folder.title || '')]) : titled
  const visible = matches && hierarchyAround(matches.map((folder) => folder.id), placed)
  const filtering = visible !== null
  const hasRowsUnder = (folder: FolderRow) => Number(folder.child_count) > 0 && placed.childrenOf.has(folder.id)
  const collapsibleIds = folders.filter(hasRowsUnder).map((folder) => folder.id)
  const hasCollapsible = collapsibleIds.length > 0
  const allCollapsed = hasCollapsible && collapsibleIds.every((id) => !expandedIds.has(id))
  const selectedId = options.selectedId == null || options.selectedId === '' ? null : String(options.selectedId)
  if (!folders.length && !filtering) {
    return { nodes: [], matchCount: 0, empty: true, emptySearch: false, similar: false, hasCollapsible, allCollapsed, collapsibleIds }
  }
  if (filtering && visible.size === 0) {
    return { nodes: [], matchCount: 0, empty: false, emptySearch: true, similar: false, hasCollapsible, allCollapsed, collapsibleIds }
  }
  const matchIds = new Set((matches ?? []).map((folder) => folder.id))

  /** Null when the counts of one folder are not known. */
  const countsOf = (folder: FolderRow): StatusCounts | null => folder.status_counts ?? (Number(folder.work_count) > 0 ? null : {})
  const below = new Map<string, StatusCounts | null>()
  const countsBelow = (id: string): StatusCounts | null => {
    if (!below.has(id)) below.set(id, sumBelow(id))
    return below.get(id)!
  }
  const sumBelow = (id: string): StatusCounts | null => {
    const all = (placed.childrenOf.get(id) ?? []).flatMap((child) => [countsOf(child), countsBelow(child.id)])
    const known = all.filter((counts) => counts !== null)
    return known.length === all.length ? addCounts(known) : null
  }
  const shelfFor = (folder: FolderRow): FolderShelf | null => {
    const inSubfolders = !(Number(folder.work_count) > 0)
    const counts = inSubfolders ? countsBelow(folder.id) : countsOf(folder)
    const shelf = counts && shelfOf(folder.id, counts)
    return shelf && { ...shelf, below: inSubfolders }
  }

  const renderNode = (node: FolderRow, depth: number): FolderTreeNode => {
    const childCount = Number(node.child_count) || 0
    const workCount = Number(node.work_count) || 0
    const hasChildren = hasRowsUnder(node)
    const childRows = (placed.childrenOf.get(node.id) || []).filter((child) => !filtering || visible.has(child.id))
    const collapsed = filtering ? false : hasChildren && !expandedIds.has(node.id)
    return {
      id: node.id,
      title: node.title || t('folders.tree.fallbackTitle'),
      depth,
      meta: folderTreeMetaLabel(workCount, childCount),
      ...lookOf(node),
      match: filtering && matchIds.has(node.id),
      selected: selectedId !== null && selectedId === node.id,
      hasChildren,
      collapsed,
      childCount,
      workCount,
      shelf: options.shelves ? shelfFor(node) : null,
      children: hasChildren ? childRows.map((child) => renderNode(child, depth + 1)) : [],
    }
  }

  const roots = (placed.childrenOf.get('') || []).filter((folder) => !filtering || visible.has(folder.id))
  return {
    nodes: roots.map((folder) => renderNode(folder, 0)),
    matchCount: similar ? 0 : matchIds.size,
    empty: false,
    emptySearch: false,
    similar,
    hasCollapsible,
    allCollapsed,
    collapsibleIds,
  }
}

/** Parents of `folderId`, plus itself when it has children. One parent-index walk. */
export function folderDetailExpandIds(folderId: string, rows: readonly FolderRow[]): string[] {
  const id = String(folderId || '')
  if (!id) return []
  const byId = new Map(rows.map((row) => [row.id, row]))
  const ids: string[] = []
  let current = byId.get(id)
  const guard = new Set<string>()
  while (current?.parent_id && !guard.has(current.id)) {
    guard.add(current.id)
    ids.push(String(current.parent_id))
    current = byId.get(String(current.parent_id))
  }
  const self = byId.get(id)
  if (self && Number(self.child_count) > 0) ids.push(id)
  return ids
}

/** Flat subfolder rows. Same meta as the tree, never expandable. */
export function folderSubfolderNodes(children: readonly unknown[]): FolderTreeNode[] {
  const rows = children
    .map((row) => {
      if (!row || typeof row !== 'object') return null
      const record = row as { id?: unknown; title?: unknown; work_count?: unknown; child_count?: unknown }
      const id = record.id == null ? '' : String(record.id).trim()
      if (!id) return null
      const workCount = Number(record.work_count) || 0
      const childCount = Number(record.child_count) || 0
      return {
        id,
        title: record.title == null || String(record.title).trim() === '' ? t('folders.tree.fallbackTitle') : String(record.title),
        workCount,
        childCount,
        ...lookOf(row),
      }
    })
    .filter((row) => !!row)
    .sort((a, b) => window.prksCompareNames(a.title, b.title))
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    depth: 0,
    meta: folderTreeMetaLabel(row.workCount, row.childCount),
    color: row.color,
    symbol: row.symbol,
    match: false,
    selected: false,
    hasChildren: false,
    collapsed: false,
    childCount: row.childCount,
    workCount: row.workCount,
    children: [],
  }))
}

function isSafeInternalHref(href: string): boolean {
  const value = href.trim()
  if (!value || /[\\\u0000-\u001f\u007f]/.test(value)) return false
  if (value.startsWith('#')) return !value.includes('javascript:') && !value.includes('data:')
  if (value.startsWith('/') && !value.startsWith('//')) {
    return !value.includes('javascript:') && !value.includes('data:')
  }
  return false
}

/** Page-summary parts. Unknown and empty parts are omitted. Links stay same-app. */
export function normalizeGlanceParts(parts: readonly unknown[] | null | undefined): GlancePart[] {
  if (!Array.isArray(parts)) return []
  const out: GlancePart[] = []
  for (const part of parts) {
    if (part == null || part === false) continue
    if (typeof part === 'number') {
      if (!Number.isFinite(part)) continue
      out.push({ text: String(part) })
      continue
    }
    if (typeof part === 'string') {
      const text = part.trim()
      if (text) out.push({ text })
      continue
    }
    if (typeof part !== 'object') continue
    const record = part as { text?: unknown; href?: unknown; unknown?: unknown; html?: unknown }
    if (record.unknown === true || Object.prototype.hasOwnProperty.call(record, 'html')) continue
    const text = record.text == null ? '' : String(record.text).trim()
    if (!text) continue
    const href = record.href == null ? '' : String(record.href)
    if (href && isSafeInternalHref(href)) out.push({ text, href: href.trim() })
    else out.push({ text })
  }
  return out
}

export interface FolderDetailTreeSnapshot {
  readonly status: 'ready' | 'error'
  readonly rows: readonly unknown[]
  readonly selectedId: string
  readonly selectionOnly: boolean
}

export function readFolderDetailTreeSnapshot(value: unknown): FolderDetailTreeSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const record = value as {
    status?: unknown
    rows?: unknown
    selectedId?: unknown
    selectionOnly?: unknown
  }
  if (record.status !== 'ready' && record.status !== 'error') return null
  return {
    status: record.status,
    rows: Array.isArray(record.rows) ? record.rows : [],
    selectedId: record.selectedId == null ? '' : String(record.selectedId),
    selectionOnly: record.selectionOnly === true,
  }
}
