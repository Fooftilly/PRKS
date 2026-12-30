/**
 * Named workspaces: saving, switching and managing the layouts that
 * `workspace-persistence.js` stores. Storage and the live workspace stay
 * classic; this module decides what a switch opens and what it reports.
 * Every storage call is asynchronous; only the list is the page's cached copy.
 */
import { t } from '../../i18n'
import {
  MAX_WORKSPACE_NAME_LENGTH,
  normalizeWorkspaceName,
  withoutPersistedTabs,
  type NamedWorkspace,
  type PersistedWorkspace,
} from '../../workspace/persisted'
import { ROUTE_META, defaultRouteLabelKind, parseRoute } from '../../routing/route-model'
import { savedViewRecords } from '../saved-views/records'

export interface NamedWorkspaceSummary {
  readonly id: string
  readonly name: string
  readonly savedAt: number
  readonly archived: boolean
  /** The open layout belongs to this workspace, and is saved into it unless it is locked. */
  readonly active: boolean
  readonly locked: boolean
  /** Open, and the panes differ from those that Back to the saved layout brings. */
  readonly changed: boolean
  readonly layout: PersistedWorkspace
}

export type NamedWorkspaceError =
  | 'name_required'
  | 'name_taken'
  | 'not_found'
  | 'not_persistable'
  | 'unavailable'
  | 'write_failed'
  | 'archived'
  | 'locked'

export type NamedWorkspaceWrite =
  | { readonly ok: true; readonly workspace?: NamedWorkspaceSummary }
  | { readonly ok: false; readonly error: NamedWorkspaceError }

export interface NamedWorkspaceStore {
  list(): NamedWorkspaceSummary[]
  read(id: string): Promise<NamedWorkspace | null>
  saveCurrent(name: string): Promise<NamedWorkspaceWrite>
  updateWithCurrent(id: string): Promise<NamedWorkspaceWrite>
  rename(id: string, name: string): Promise<NamedWorkspaceWrite>
  duplicate(id: string, name: string): Promise<NamedWorkspaceWrite>
  remove(id: string): Promise<NamedWorkspaceWrite>
  setArchived(id: string, archived: boolean): Promise<NamedWorkspaceWrite>
  setLocked(id: string, locked: boolean): Promise<NamedWorkspaceWrite>
  subscribe(listener: () => void): () => void
}

/** A stored workspace with the revision it was read at. */
export type NamedWorkspaceRead = NamedWorkspace & { readonly revision?: number }

/** The revision and archive count of the record whose layout a switch opened. */
export interface CheckedRevision {
  readonly revision: number
  readonly archives: number
}

export interface SwitchDeps {
  readonly read: (id: string) => Promise<NamedWorkspaceRead | null>
  /** Writes changes still owed to the workspace, such as one a closed tab left; false when one could not be written. */
  readonly settleOwed: (id: string) => Promise<boolean>
  readonly missingRoutes: (routes: string[]) => Promise<string[]>
  /**
   * `current` turns false once a later switch starts; the layout must not commit after that.
   * `committed` runs when the new layout replaces the old one, which can be well before routes render.
   */
  readonly apply: (
    layout: PersistedWorkspace,
    current: () => Promise<boolean>,
    committed: () => void,
    owned: () => boolean,
  ) => Promise<boolean>
  readonly notice: (message: string) => void
  readonly activeId: () => string | null
  /** Whether the open panes differ from the layout that workspace `id` was opened with. */
  readonly changed: (id: string) => boolean
  /**
   * Pending changes go to the previous active workspace first; false, with nothing changed, when they could not be saved.
   * `restore` relinks the workspace unlinked last only while it is unchanged by archiving; otherwise it links none.
   * `checked` names the record the open layout came from, so a save made since is never replaced by it.
   * Opening a workspace resolves false when it could not be linked.
   */
  readonly setActive: (id: string | null, restore?: boolean, checked?: CheckedRevision) => Promise<boolean>
}

export type SwitchOutcome =
  | { readonly status: 'switched'; readonly skipped: readonly string[] }
  | { readonly status: 'cancelled' | 'unreadable' | 'nothing-left' | 'superseded' | 'already-open' | 'unsaved' }

const UNAVAILABLE: NamedWorkspaceWrite = { ok: false, error: 'unavailable' }

async function written(result: Promise<NamedWorkspaceWrite> | undefined): Promise<NamedWorkspaceWrite> {
  return (await result) ?? UNAVAILABLE
}

export function browserNamedWorkspaceStore(): NamedWorkspaceStore {
  return {
    list: () => window.prksListNamedWorkspaces?.() ?? [],
    read: async (id) => (await window.prksReadNamedWorkspace?.(id)) ?? null,
    saveCurrent: (name) => written(window.prksSaveNamedWorkspace?.(name, window.prksWorkspaceSnapshot?.() ?? null)),
    updateWithCurrent: (id) =>
      written(window.prksSaveNamedWorkspace?.('', window.prksWorkspaceSnapshot?.() ?? null, { id })),
    rename: (id, name) => written(window.prksRenameNamedWorkspace?.(id, name)),
    duplicate: (id, name) => written(window.prksDuplicateNamedWorkspace?.(id, name)),
    remove: (id) => written(window.prksDeleteNamedWorkspace?.(id)),
    setArchived: (id, archived) => written(window.prksSetNamedWorkspaceArchived?.(id, archived)),
    setLocked: (id, locked) => written(window.prksSetNamedWorkspaceLocked?.(id, locked)),
    subscribe: (listener) => window.prksSubscribeNamedWorkspaces?.(listener) ?? (() => {}),
  }
}

type SavedViewGet = (viewId: string) => Promise<unknown>

/** Saved Views are created online only, so a view the server lacks was deleted. A failed read keeps the tab. */
export async function missingSavedViewRoutes(routes: readonly string[], get: SavedViewGet): Promise<string[]> {
  const gone = await Promise.all(
    routes.map(async (route) => {
      const parsed = parseRoute(route)
      if (parsed.name !== 'saved-view-detail') return false
      try {
        return (await get(parsed.params.viewId)) === null
      } catch {
        return false
      }
    }),
  )
  return routes.filter((_route, i) => gone[i])
}

export function browserSwitchDeps(getSavedView: SavedViewGet = (viewId) => savedViewRecords().get(viewId)): SwitchDeps {
  return {
    read: async (id) => {
      // A pending change to the open workspace must land before its stored layout is read and reapplied.
      await window.prksFlushWorkspacePersistence?.()
      return (await window.prksReadNamedWorkspace?.(id)) ?? null
    },
    settleOwed: async (id) => (await window.prksSettleNamedWorkspace?.(id)) ?? true,
    missingRoutes: async (routes) => {
      const [records, views] = await Promise.all([
        window.prksWorkspaceMissingRoutes?.(routes) ?? [],
        missingSavedViewRoutes(routes, getSavedView),
      ])
      return [...records, ...views]
    },
    apply: async (layout, current, committed, owned) =>
      (await window.prksWorkspaceApplyLayout?.(layout, current, committed, owned)) === true,
    notice: (message) => window.prksWorkspaceNotice?.(message),
    activeId: () => window.prksActiveNamedWorkspaceId?.() ?? null,
    changed: (id) => window.prksListNamedWorkspaces?.().find((item) => item.id === id)?.changed === true,
    setActive: async (id, restore, checked) =>
      (await window.prksSetActiveNamedWorkspace?.(id, restore ? { restore } : checked ? { ...checked } : undefined)) ?? true,
  }
}

export function namedWorkspaceErrorMessage(error: NamedWorkspaceError, name = ''): string {
  switch (error) {
    case 'name_required':
      return t('workspaces.error.nameRequired')
    case 'name_taken':
      return t('workspaces.error.nameTaken', { name: normalizeWorkspaceName(name) })
    case 'not_found':
      return t('workspaces.error.notFound')
    case 'not_persistable':
      return t('workspaces.error.notPersistable')
    case 'unavailable':
      return t('workspaces.error.unavailable')
    case 'write_failed':
      return t('workspaces.error.writeFailed')
    case 'archived':
      return t('workspaces.error.archived')
    case 'locked':
      return t('workspaces.error.locked')
  }
}

/** “Name copy”, then “Name copy 2”, … until no saved workspace has it. */
export function duplicateName(name: string, taken: readonly string[]): string {
  const folded = new Set(taken.map((item) => item.toLocaleLowerCase()))
  const stem = Array.from(normalizeWorkspaceName(name))
  const withSuffix = (suffix: string): string =>
    normalizeWorkspaceName(stem.slice(0, MAX_WORKSPACE_NAME_LENGTH - suffix.length).join('').trimEnd() + suffix)
  const base = withSuffix(t('workspaces.copySuffix'))
  if (!folded.has(base.toLocaleLowerCase())) return base
  for (let n = 2; ; n += 1) {
    const candidate = withSuffix(t('workspaces.copySuffixN', { n }))
    if (!folded.has(candidate.toLocaleLowerCase())) return candidate
  }
}

/** A record title as stored; a route's built-in title in the active language. */
function tabLabel(tab: { readonly route: string; readonly title?: string; readonly titleKind?: 'route' }): string {
  const title = tab.title?.trim() ?? ''
  const builtIn = tab.titleKind ?? (title ? defaultRouteLabelKind(tab.route, title) : 'loading')
  if (!builtIn) return title
  const meta = ROUTE_META[parseRoute(tab.route).name]
  return builtIn === 'route' ? meta.title : meta.loadingTitle
}

export function switchedMessage(name: string, skipped: readonly string[], back = false): string {
  const opened = back ? t('workspaces.wentBack', { name }) : t('workspaces.opened', { name })
  if (!skipped.length) return opened
  return t('workspaces.skipped', { opened, count: skipped.length, tabs: skipped.join(', ') })
}

let latestSwitch = 0
/** The workspace the latest unfinished switch opens; cycling steps on from it. */
let pendingTarget: string | null = null
/** The active workspace before the first of overlapping switches; a failed switch returns to it. */
let activeBeforeSwitch: string | null | undefined

/** Only the latest switch settles the link: to its workspace, or back to the one before. */
async function settleActive(deps: SwitchDeps, id?: string, checked?: CheckedRevision): Promise<boolean> {
  if (activeBeforeSwitch === undefined) return true
  const before = activeBeforeSwitch
  activeBeforeSwitch = undefined
  if (id) return deps.setActive(id, undefined, checked)
  return deps.setActive(before, true)
}

function checkedRevision(record: NamedWorkspaceRead): CheckedRevision | undefined {
  return record.revision === undefined ? undefined : { revision: record.revision, archives: record.archives ?? 0 }
}

async function refuseArchived(record: NamedWorkspace, deps: SwitchDeps): Promise<SwitchOutcome> {
  deps.notice(`Workspace “${record.name}” is archived. Restore it to open it.`)
  await settleActive(deps)
  return { status: 'cancelled' }
}

/** `back`: the layout that the workspace was last opened or named with. A locked one always keeps it. */
function layoutToOpen(record: NamedWorkspace, back: boolean): PersistedWorkspace {
  return back ? record.start ?? record.workspace : record.workspace
}

function layoutKey(record: NamedWorkspace, back: boolean): string {
  return JSON.stringify([record.workspace, layoutToOpen(record, back)])
}

/** The stored record while it still holds the layout a switch checked and is about to open; null otherwise. */
async function stillSaved(record: NamedWorkspace, deps: SwitchDeps, back: boolean): Promise<NamedWorkspaceRead | null> {
  const now = await deps.read(record.id)
  return now && !now.archived && layoutKey(now, back) === layoutKey(record, back) ? now : null
}

/** A locked workspace does not take the changes of its open panes, so opening it again puts them back. */
function putsPanesBack(record: NamedWorkspace, deps: SwitchDeps): boolean {
  return !!record.locked && deps.changed(record.id)
}

/** The record with its missing routes, checked against a reread so a change during the check is not lost. */
async function checkRecord(
  id: string,
  run: number,
  deps: SwitchDeps,
  back: boolean,
): Promise<{ readonly record: NamedWorkspaceRead; readonly missing: Set<string> } | SwitchOutcome> {
  // A tab that closed before its change was saved may have left a newer layout of this workspace than its record.
  const settled = await deps.settleOwed(id)
  if (run !== latestSwitch) return { status: 'superseded' }
  if (!settled) {
    const name = (await deps.read(id))?.name
    if (run !== latestSwitch) return { status: 'superseded' }
    deps.notice(`${name ? `“${name}”` : 'The workspace'} was not opened: its latest changes could not be saved. The browser’s local storage may be full.`)
    await settleActive(deps)
    return { status: 'unsaved' }
  }
  let record = await deps.read(id)
  if (run !== latestSwitch) return { status: 'superseded' }
  for (let attempt = 0; record && attempt < 3; attempt += 1) {
    if (record.archived) return refuseArchived(record, deps)
    const checked = layoutKey(record, back)
    let missing: Set<string>
    try {
      missing = new Set(await deps.missingRoutes(Array.from(new Set(layoutToOpen(record, back).tabs.map((tab) => tab.route)))))
    } catch {
      missing = new Set()
    }
    if (run !== latestSwitch) return { status: 'superseded' }
    if (!back && activeBeforeSwitch === undefined && deps.activeId() === id && !putsPanesBack(record, deps)) {
      deps.notice(`Workspace “${record.name}” is already open.`)
      return { status: 'already-open' }
    }
    const reread = await deps.read(id)
    if (run !== latestSwitch) return { status: 'superseded' }
    if (reread && !reread.archived && layoutKey(reread, back) === checked) return { record: reread, missing }
    record = reread
  }
  if (record?.archived) return refuseArchived(record, deps)
  if (!record) {
    deps.notice('This workspace can’t be opened: it is damaged or was saved by another version of PRKS.')
    await settleActive(deps)
    return { status: 'unreadable' }
  }
  deps.notice(`Workspace “${record.name}” was not opened: it kept changing. Try again.`)
  await settleActive(deps)
  return { status: 'cancelled' }
}

/**
 * Opens a named workspace in place of the current layout. Tabs naming a
 * deleted record are left out and reported. The current layout stays when
 * the stored value cannot be read, nothing in it survives, a tab with
 * unsaved changes refuses to leave, or a later switch started meanwhile.
 */
export async function switchToNamedWorkspace(id: string, deps: SwitchDeps = browserSwitchDeps()): Promise<SwitchOutcome> {
  const run = ++latestSwitch
  pendingTarget = id
  try {
    // The open workspace already holds the live layout; reapplying it could drop changes made during the record checks.
    if (activeBeforeSwitch === undefined && deps.activeId() === id) {
      const open = await deps.read(id)
      if (run !== latestSwitch) return { status: 'superseded' }
      // The read can end the link (archived, restored or deleted elsewhere); then this request opens the workspace.
      if (open && activeBeforeSwitch === undefined && deps.activeId() === id) {
        if (putsPanesBack(open, deps)) return await runSwitch(id, run, deps, true)
        deps.notice(`Workspace “${open.name}” is already open.`)
        return { status: 'already-open' }
      }
    }
    return await runSwitch(id, run, deps)
  } finally {
    if (run === latestSwitch) pendingTarget = null
  }
}

/** Puts the open workspace back to the layout that it was last opened or named with. */
export async function backToSavedLayout(id: string, deps: SwitchDeps = browserSwitchDeps()): Promise<SwitchOutcome> {
  if (activeBeforeSwitch !== undefined || deps.activeId() !== id) return { status: 'superseded' }
  const run = ++latestSwitch
  pendingTarget = id
  try {
    return await runSwitch(id, run, deps, true)
  } finally {
    if (run === latestSwitch) pendingTarget = null
  }
}

async function runSwitch(id: string, run: number, deps: SwitchDeps, back = false): Promise<SwitchOutcome> {
  const checked = await checkRecord(id, run, deps, back)
  if ('status' in checked) return checked
  if (run !== latestSwitch) return { status: 'superseded' }
  const { record, missing } = checked
  const layout = layoutToOpen(record, back)
  const dropped = layout.tabs.filter((tab) => missing.has(tab.route))
  const next = withoutPersistedTabs(layout, new Set(dropped.map((tab) => tab.id)))
  if (!next) {
    deps.notice(`Workspace “${record.name}” was not opened: every item in it was deleted.`)
    await settleActive(deps)
    return { status: 'nothing-left' }
  }
  const current = () => run === latestSwitch
  let unsettled = false
  let opened: NamedWorkspaceRead = record
  // Another tab may save the workspace, or leave it a change, during a leave prompt; adopting the older layout would later overwrite it.
  const committable = async (): Promise<boolean> => {
    if (!current()) return false
    unsettled = !(await deps.settleOwed(record.id))
    if (unsettled || !current()) return false
    const now = await stillSaved(record, deps, back)
    if (now) opened = now
    return !!now && current()
  }
  const first = activeBeforeSwitch === undefined
  const before = first ? deps.activeId() : activeBeforeSwitch
  activeBeforeSwitch = before
  // Nothing may autosave into either workspace while the layout is replaced.
  if (!(await deps.setActive(null))) {
    if (first && current()) activeBeforeSwitch = undefined
    deps.notice(`“${record.name}” was not opened: changes to the open workspace could not be saved. The browser’s local storage may be full.`)
    return { status: 'unsaved' }
  }
  if (!current()) return { status: 'superseded' }
  let linking: Promise<boolean> | undefined
  const applied = await deps.apply(
    next,
    committable,
    () => {
      linking = settleActive(deps, record.id, checkedRevision(opened))
    },
    current,
  )
  if (!current()) return { status: 'superseded' }
  const linked = await (linking ?? settleActive(deps, applied ? record.id : undefined, checkedRevision(opened)))
  if (!applied && unsettled) {
    deps.notice(`“${record.name}” was not opened: its latest changes could not be saved. The browser’s local storage may be full.`)
  } else if (!applied && !(await stillSaved(record, deps, back))) {
    deps.notice(`Workspace “${record.name}” changed in another tab while it was opening. Open it again.`)
  }
  if (!applied) return { status: 'cancelled' }
  const skipped = dropped.map(tabLabel)
  deps.notice(
    linked
      ? switchedMessage(record.name, skipped, back)
      : `Opened the layout of “${record.name}”, but later changes will not be saved to it: it was archived, deleted or could not be read. Open it again.`,
  )
  return { status: 'switched', skipped }
}

/** Ctrl/Cmd+Alt+] is next and Ctrl/Cmd+Alt+[ is previous; 0 for any other key. */
export function cycleShortcutDirection(event: KeyboardEvent): 1 | -1 | 0 {
  if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey) return 0
  if (event.code === 'BracketRight') return 1
  if (event.code === 'BracketLeft') return -1
  return 0
}

/** The next active saved workspace in list order, wrapping; null when there is none to go to. */
export function cycleTarget(
  items: readonly NamedWorkspaceSummary[],
  activeId: string | null,
  direction: 1 | -1,
): NamedWorkspaceSummary | null {
  const open = items.filter((item) => !item.archived)
  const at = open.findIndex((item) => item.id === activeId)
  if (at < 0) return (direction === 1 ? open[0] : open[open.length - 1]) ?? null
  if (open.length < 2) return null
  return open[(at + direction + open.length) % open.length] ?? null
}

export async function cycleNamedWorkspace(
  direction: 1 | -1,
  store: NamedWorkspaceStore = browserNamedWorkspaceStore(),
  deps: SwitchDeps = browserSwitchDeps(),
): Promise<SwitchOutcome | null> {
  const items = store.list()
  const target = cycleTarget(items, pendingTarget ?? deps.activeId(), direction)
  if (!target) {
    let message = 'No saved workspaces yet.'
    if (items.some((item) => !item.archived)) message = 'No other saved workspace to switch to.'
    else if (items.length) message = 'Every saved workspace is archived. Restore one to switch to it.'
    deps.notice(message)
    return null
  }
  return switchToNamedWorkspace(target.id, deps)
}
