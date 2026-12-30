/**
 * The stored workspace layout: tabs, the Secondary split tree, pane ratios,
 * the split mode and the focused pane. The autosave and every named
 * workspace store this one shape; `workspace-persistence.js` owns the
 * storage and `workspace-tabs.js` turns a parsed layout back into live state.
 *
 * Parsing never repairs a value: anything it cannot prove is reported as
 * `malformed` or `unknown-version`, so a caller can refuse it without
 * touching the layout it already has.
 */
import { DEFAULT_MAIN_SPLIT_RATIO, MAX_SECONDARY_LEAVES } from './constants'
import type { SplitAxis, WorkspaceMode } from './types'

export const PERSISTED_WORKSPACE_VERSION = 1
export const NAMED_WORKSPACE_VERSION = 1
export const MAX_WORKSPACE_NAME_LENGTH = 80
/** The last instant a JavaScript Date can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000

const MAX_TITLE = 200
const MAX_ROUTE = 2048
const TAB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const ICON_RE = /^[a-z0-9-]{1,40}$/i
const NAMED_ID_RE = /^ws-[a-z0-9]{4,40}$/
// Runtime-only fields. A stored value carrying one did not come from this model.
const RUNTIME_KEYS: Readonly<Record<string, true>> = {
  generation: true,
  mounted: true,
  controller: true,
  runtime: true,
  narrowFallback: true,
  effectiveRatio: true,
  history: true,
  historyIndex: true,
  titleRouteGen: true,
}

/** What a tab on a file showed: its PDF, its video, or its notes alone. */
export type TabSurface = 'pdf' | 'video' | 'notes'

export interface PersistedTab {
  readonly id: string
  readonly route: string
  readonly title?: string
  /** `route`: the tab showed its route's own title; `title` then holds it in English for older readers, and a restore names the tab in the active language. */
  readonly titleKind?: 'route'
  readonly icon?: string
  readonly color?: string
  /** Only for a file that was on the screen. */
  readonly surface?: TabSurface
}

export interface PersistedLeaf {
  readonly type: 'leaf'
  readonly tabId: string
}

export interface PersistedSplit {
  readonly type: 'split'
  readonly axis: SplitAxis
  readonly ratio: number
  readonly first: PersistedPaneNode
  readonly second: PersistedPaneNode
}

export type PersistedPaneNode = PersistedLeaf | PersistedSplit

export interface PersistedWorkspace {
  readonly version: typeof PERSISTED_WORKSPACE_VERSION
  readonly tabs: readonly PersistedTab[]
  readonly mainTabId: string
  /** Main or a Secondary leaf. Absent means Main. */
  readonly focusedTabId?: string
  readonly secondaryTree: PersistedPaneNode | null
  readonly mode: WorkspaceMode
  readonly mainSplitRatio: number
}

export interface NamedWorkspace {
  readonly version: typeof NAMED_WORKSPACE_VERSION
  readonly id: string
  readonly name: string
  /** Epoch milliseconds of the last save or update. */
  readonly savedAt: number
  /** Absent means active. Archived workspaces are kept but not listed, offered or cycled. */
  readonly archived?: true
  /** How often the workspace was archived; absent means never. A tab linked before an archive stays unlinked. */
  readonly archives?: number
  /** Present: the workspace takes no change while it is open. */
  readonly locked?: true
  readonly workspace: PersistedWorkspace
  /** The layout when the workspace was last opened or named; absent while `workspace` still shows the same panes. */
  readonly start?: PersistedWorkspace
}

/** Route policy from the route model; absent checks accept every route. */
export interface PersistedRouteChecks {
  readonly routeKnown?: (hash: string) => boolean
  readonly routeSupportsTile?: (hash: string) => boolean
}

export type ParseFailure = 'malformed' | 'unknown-version'

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ParseFailure }

/** Live state as `workspace-tabs.js` snapshots it; only the stored fields are read. */
export interface WorkspaceLayoutSource {
  readonly tabs?: readonly {
    readonly id?: unknown
    readonly route?: unknown
    readonly title?: unknown
    readonly titleKind?: unknown
    readonly icon?: unknown
    readonly color?: unknown
    readonly surface?: unknown
  }[]
  readonly mainTabId?: unknown
  readonly focusedTabId?: unknown
  readonly secondaryTree?: unknown
  readonly mode?: unknown
  readonly mainSplitRatio?: unknown
}

type Plain = Record<string, unknown>

function isPlain(value: unknown): value is Plain {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function clampRatio(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

export function isPersistedTabId(value: unknown): value is string {
  if (typeof value !== 'string' || !TAB_ID_RE.test(value)) return false
  if (!/^tab-\d+$/.test(value)) return true
  const n = Number(value.slice(4))
  return /^tab-[1-9]\d*$/.test(value) && Number.isSafeInteger(n)
}

export function isPersistedRoute(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length < 3 || value.length > MAX_ROUTE) return false
  if (!value.startsWith('#/')) return false
  return !/[\s\u0000-\u001F]/.test(value)
}

function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, MAX_TITLE)
}

function cleanIcon(value: unknown): string {
  return typeof value === 'string' && ICON_RE.test(value) ? value : ''
}

/** A stored layout nests a few levels per pane; anything deeper did not come from this model. */
const MAX_STORED_DEPTH = 64

/** True for a runtime key at any depth, or nesting deeper than any stored layout. */
function unstorableShape(value: unknown): boolean {
  const pending: [unknown, number][] = [[value, 0]]
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next
    if (!Array.isArray(node) && !isPlain(node)) continue
    if (depth > MAX_STORED_DEPTH) return true
    for (const [key, child] of Object.entries(node)) {
      if (!Array.isArray(node) && RUNTIME_KEYS[key] === true) return true
      pending.push([child, depth + 1])
    }
  }
  return false
}

function tabOut(id: string, tab: Plain & { readonly route: string }): PersistedTab {
  const title = cleanTitle(tab.title)
  const icon = cleanIcon(tab.icon)
  const color = cleanIcon(tab.color)
  const { route, titleKind, surface } = tab
  return {
    id,
    route,
    ...(title ? { title } : {}),
    ...(titleKind === 'route' ? { titleKind } : {}),
    ...(icon ? { icon } : {}),
    ...(color ? { color } : {}),
    ...(surface === 'pdf' || surface === 'video' || surface === 'notes' ? { surface } : {}),
  }
}

function treeOut(node: unknown): PersistedPaneNode | null {
  if (!isPlain(node)) return null
  if (node.type === 'leaf') return node.tabId ? { type: 'leaf', tabId: String(node.tabId) } : null
  if (node.type !== 'split') return null
  const first = treeOut(node.first)
  const second = treeOut(node.second)
  if (!first || !second) return null
  return {
    type: 'split',
    axis: node.axis === 'top-bottom' ? 'top-bottom' : 'left-right',
    ratio: clampRatio(node.ratio, 0.5),
    first,
    second,
  }
}

export function collectPersistedLeafIds(node: PersistedPaneNode | null): string[] {
  if (!node) return []
  if (node.type === 'leaf') return [node.tabId]
  return collectPersistedLeafIds(node.first).concat(collectPersistedLeafIds(node.second))
}

/** Focus that is still visible in `layout`, else Main. */
function visibleFocus(
  focused: unknown,
  mainTabId: string,
  mode: WorkspaceMode,
  tree: PersistedPaneNode | null,
): string | undefined {
  if (typeof focused !== 'string' || focused === mainTabId) return undefined
  if (mode !== 'tiled' || !collectPersistedLeafIds(tree).includes(focused)) return undefined
  return focused
}

/**
 * The stored form of a live workspace, or null when the live state has no
 * tab, no Main, or a tab this model cannot store.
 */
export function serializePersistedWorkspace(state: WorkspaceLayoutSource | null | undefined): PersistedWorkspace | null {
  if (!state || !Array.isArray(state.tabs) || !state.tabs.length || !state.mainTabId) return null
  const tabs: PersistedTab[] = []
  for (const tab of state.tabs) {
    if (!tab || !isPersistedTabId(tab.id) || !isPersistedRoute(tab.route)) return null
    tabs.push(tabOut(tab.id, { ...tab, route: tab.route }))
  }
  const mainTabId = String(state.mainTabId)
  const secondaryTree = treeOut(state.secondaryTree)
  const mode: WorkspaceMode = state.mode === 'tiled' ? 'tiled' : 'stacked'
  const focusedTabId = visibleFocus(state.focusedTabId, mainTabId, mode, secondaryTree)
  return {
    version: PERSISTED_WORKSPACE_VERSION,
    tabs,
    mainTabId,
    ...(focusedTabId ? { focusedTabId } : {}),
    secondaryTree,
    mode,
    mainSplitRatio: clampRatio(state.mainSplitRatio, DEFAULT_MAIN_SPLIT_RATIO),
  }
}

function parseTree(node: unknown, seen: Set<string>): PersistedPaneNode | null {
  if (!isPlain(node)) return null
  if (node.type === 'leaf') {
    if (!isPersistedTabId(node.tabId) || seen.has(node.tabId)) return null
    seen.add(node.tabId)
    return { type: 'leaf', tabId: node.tabId }
  }
  if (node.type !== 'split') return null
  const axis = node.axis
  if ((axis !== 'left-right' && axis !== 'top-bottom') || !isRatio(node.ratio)) return null
  const first = parseTree(node.first, seen)
  const second = first ? parseTree(node.second, seen) : null
  if (!first || !second) return null
  return { type: 'split', axis, ratio: node.ratio, first, second }
}

const MALFORMED = { ok: false, reason: 'malformed' } as const

export function parsePersistedWorkspace(raw: unknown, checks: PersistedRouteChecks = {}): ParseResult<PersistedWorkspace> {
  if (!isPlain(raw)) return MALFORMED
  if (raw.version !== PERSISTED_WORKSPACE_VERSION) {
    return typeof raw.version === 'number' ? { ok: false, reason: 'unknown-version' } : MALFORMED
  }
  if (!Array.isArray(raw.tabs) || !raw.tabs.length) return MALFORMED
  if (!isPersistedTabId(raw.mainTabId)) return MALFORMED
  if (raw.mode !== 'stacked' && raw.mode !== 'tiled') return MALFORMED
  if (!isRatio(raw.mainSplitRatio)) return MALFORMED
  if (unstorableShape(raw)) return MALFORMED

  const byId = new Map<string, PersistedTab>()
  for (const tab of raw.tabs as unknown[]) {
    if (!isPlain(tab) || !isPersistedTabId(tab.id) || byId.has(tab.id)) return MALFORMED
    if (!isPersistedRoute(tab.route)) return MALFORMED
    if (checks.routeKnown && !checks.routeKnown(tab.route)) return MALFORMED
    if (tab.titleKind !== undefined && tab.titleKind !== 'route') return MALFORMED
    byId.set(tab.id, tabOut(tab.id, { ...tab, route: tab.route }))
  }
  const mainTabId = raw.mainTabId
  if (!byId.has(mainTabId)) return MALFORMED

  let secondaryTree: PersistedPaneNode | null = null
  if (raw.secondaryTree != null) {
    const seen = new Set<string>()
    secondaryTree = parseTree(raw.secondaryTree, seen)
    if (!secondaryTree || seen.size > MAX_SECONDARY_LEAVES || seen.has(mainTabId)) return MALFORMED
    for (const id of seen) {
      const tab = byId.get(id)
      if (!tab) return MALFORMED
      if (checks.routeSupportsTile && !checks.routeSupportsTile(tab.route)) return MALFORMED
    }
  } else if (raw.mode === 'tiled') {
    return MALFORMED
  }

  let focusedTabId: string | undefined
  if (raw.focusedTabId !== undefined) {
    if (!isPersistedTabId(raw.focusedTabId) || !byId.has(raw.focusedTabId)) return MALFORMED
    focusedTabId = visibleFocus(raw.focusedTabId, mainTabId, raw.mode, secondaryTree)
  }

  return {
    ok: true,
    value: {
      version: PERSISTED_WORKSPACE_VERSION,
      tabs: Array.from(byId.values()),
      mainTabId,
      ...(focusedTabId ? { focusedTabId } : {}),
      secondaryTree,
      mode: raw.mode,
      mainSplitRatio: raw.mainSplitRatio,
    },
  }
}

function pruneTree(node: PersistedPaneNode | null, drop: ReadonlySet<string>): PersistedPaneNode | null {
  if (!node) return null
  if (node.type === 'leaf') return drop.has(node.tabId) ? null : node
  const first = pruneTree(node.first, drop)
  const second = pruneTree(node.second, drop)
  if (!first) return second
  if (!second) return first
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

/**
 * `layout` without the tabs in `drop`. A dropped Main is replaced by the
 * first surviving Secondary leaf, else the first surviving tab. Null when
 * no tab survives.
 */
export function withoutPersistedTabs(layout: PersistedWorkspace, drop: ReadonlySet<string>): PersistedWorkspace | null {
  if (!drop.size) return layout
  const tabs = layout.tabs.filter((tab) => !drop.has(tab.id))
  if (!tabs.length) return null
  let secondaryTree = pruneTree(layout.secondaryTree, drop)
  let mainTabId = layout.mainTabId
  if (drop.has(mainTabId)) {
    const promoted = collectPersistedLeafIds(secondaryTree)[0]
    if (promoted) {
      mainTabId = promoted
      secondaryTree = pruneTree(secondaryTree, new Set([promoted]))
    } else {
      mainTabId = tabs[0]!.id
    }
  }
  const mode: WorkspaceMode = secondaryTree ? layout.mode : 'stacked'
  const focused = layout.focusedTabId && !drop.has(layout.focusedTabId) ? layout.focusedTabId : undefined
  const focusedTabId = visibleFocus(focused, mainTabId, mode, secondaryTree)
  return {
    version: PERSISTED_WORKSPACE_VERSION,
    tabs,
    mainTabId,
    ...(focusedTabId ? { focusedTabId } : {}),
    secondaryTree,
    mode,
    mainSplitRatio: layout.mainSplitRatio,
  }
}

/** Trimmed, single-spaced, without control characters; '' when nothing is left. */
export function normalizeWorkspaceName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(text).slice(0, MAX_WORKSPACE_NAME_LENGTH).join('').trim()
}

export function isNamedWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && NAMED_ID_RE.test(value)
}

/** The same places in the same panes. Titles and the focus are left out. */
export function samePanes(a: PersistedWorkspace, b: PersistedWorkspace): boolean {
  const places = (layout: PersistedWorkspace) => {
    const at = new Map(layout.tabs.map(({ id }, i) => [id, i]))
    const panes = (node: PersistedPaneNode | null): unknown =>
      !node ? null : node.type === 'leaf' ? at.get(node.tabId) : [node.axis, node.ratio, panes(node.first), panes(node.second)]
    const { mode, mainSplitRatio, secondaryTree } = layout
    return JSON.stringify([layout.tabs.map(({ route }) => route), at.get(layout.mainTabId), mode, mainSplitRatio, panes(secondaryTree)])
  }
  return places(a) === places(b)
}

export function makeNamedWorkspace(
  id: string,
  name: string,
  workspace: PersistedWorkspace,
  savedAt: number,
  { archived = false, archives = 0, locked = false, start }: {
    archived?: boolean
    archives?: number
    locked?: boolean
    start?: PersistedWorkspace | undefined
  } = {},
): NamedWorkspace {
  return {
    version: NAMED_WORKSPACE_VERSION,
    id,
    name,
    savedAt,
    ...(archived ? { archived: true as const } : {}),
    ...(archives > 0 ? { archives } : {}),
    ...(locked ? { locked: true as const } : {}),
    workspace,
    ...(start && !samePanes(start, workspace) ? { start } : {}),
  }
}

export function parseNamedWorkspace(raw: unknown, checks: PersistedRouteChecks = {}): ParseResult<NamedWorkspace> {
  if (!isPlain(raw)) return MALFORMED
  if (raw.version !== NAMED_WORKSPACE_VERSION) {
    return typeof raw.version === 'number' ? { ok: false, reason: 'unknown-version' } : MALFORMED
  }
  if (!isNamedWorkspaceId(raw.id)) return MALFORMED
  const name = normalizeWorkspaceName(raw.name)
  if (!name || name !== raw.name) return MALFORMED
  if (
    typeof raw.savedAt !== 'number' ||
    !Number.isSafeInteger(raw.savedAt) ||
    raw.savedAt < 0 ||
    raw.savedAt > MAX_DATE_MS
  ) {
    return MALFORMED
  }
  if (raw.archived !== undefined && raw.archived !== true) return MALFORMED
  if (raw.archives !== undefined && (!Number.isSafeInteger(raw.archives) || (raw.archives as number) < 1)) return MALFORMED
  if (raw.locked !== undefined && raw.locked !== true) return MALFORMED
  const workspace = parsePersistedWorkspace(raw.workspace, checks)
  if (!workspace.ok) return workspace
  const start = raw.start === undefined ? undefined : parsePersistedWorkspace(raw.start, checks)
  if (start && !start.ok) return start
  return {
    ok: true,
    value: makeNamedWorkspace(raw.id, name, workspace.value, raw.savedAt, {
      archived: raw.archived === true,
      archives: (raw.archives as number | undefined) ?? 0,
      locked: raw.locked === true,
      start: start?.value,
    }),
  }
}
