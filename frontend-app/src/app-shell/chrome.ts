import { inject, type InjectionKey, type Ref } from 'vue'
import type { NamedRecordKind } from './create-record'
import { t, type PlainMessageKey } from '../i18n'

/**
 * Published shell snapshot. `navigation.js` (`prksNoteShellChrome`) is the
 * writer. App chrome renders it and does not keep a second route or origin.
 */
export interface ShellChromeRoute {
  name?: string
  canonicalHash?: string
  hash?: string
  params?: {
    status?: string
    role?: string
    knownRole?: boolean
  }
}

export interface ShellSyncQueue {
  count: number
  queued: number
  conflicts: number
}

export type MissingBrowserFeature = 'secure-context' | 'service-worker' | 'indexeddb'

/** What stands beside the file: nothing, its Notes, or Notes and Details. */
export type WorkLayout = 'read' | 'notes' | 'all'

export interface ShellChromeSnapshot {
  route: ShellChromeRoute | null
  activeHref: string | null
  progressStatus: string | null
  connectivity: string
  /** The session ended, and the page waits for a sign-in. */
  signedOut: boolean
  processingCount: number | null
  syncQueue: ShellSyncQueue | null
  /** Browser features PRKS needs and this browser lacks. */
  missingFeatures: MissingBrowserFeature[]
  sidebarOpen: boolean
  detailsOpen: boolean
  /** The layout of the focused file; `mixed` is Details without Notes, null is another page. */
  workLayout: WorkLayout | 'mixed' | null
  disclosureRevision: number
}

export interface NavTarget {
  href: string
  status?: string
}

export type NavFamily = 'people' | 'progress'

export interface CreateAction {
  id: string
  labelKey: PlainMessageKey
  icon: string
  modalId?: string
  /** A record that asks only for a name (`create-record.ts`). */
  record?: NamedRecordKind
}

export const CREATE_ACTIONS: readonly CreateAction[] = [
  { id: 'new-file', labelKey: 'shell.create.newFile', icon: 'file-plus', modalId: 'work-modal' },
  { id: 'new-book', labelKey: 'shell.create.newBook', icon: 'book', modalId: 'work-modal' },
  { id: 'new-note', labelKey: 'notes.index.new', icon: 'notebook-pen' },
  { id: 'new-folder', labelKey: 'shell.create.newFolder', icon: 'folder', modalId: 'folder-modal' },
  { id: 'new-playlist', labelKey: 'createForms.title.newPlaylist', icon: 'clapperboard', modalId: 'playlist-modal' },
  { id: 'new-person', labelKey: 'shell.create.newPerson', icon: 'user', modalId: 'person-modal' },
  { id: 'new-group', labelKey: 'shell.create.newGroup', icon: 'users', modalId: 'group-modal' },
  { id: 'new-project', labelKey: 'projects.index.new', icon: 'telescope' },
  { id: 'new-concept', labelKey: 'concepts.index.new', icon: 'network', record: 'concept' },
  { id: 'new-position', labelKey: 'positions.index.new', icon: 'flag', record: 'position' },
  { id: 'new-argument', labelKey: 'arguments.index.newArgument', icon: 'messages-square', record: 'argument' },
  { id: 'import', labelKey: 'shell.imports', icon: 'inbox' },
]

export const chromeKey: InjectionKey<Ref<ShellChromeSnapshot>> = Symbol('prks-app-chrome')

export function useAppChrome(): Ref<ShellChromeSnapshot> {
  const value = inject(chromeKey)
  if (!value) throw new Error('App chrome is not provided')
  return value
}

export function emptyShellChrome(): ShellChromeSnapshot {
  return {
    route: null,
    activeHref: null,
    progressStatus: null,
    connectivity: 'online',
    signedOut: false,
    processingCount: null,
    syncQueue: null,
    missingFeatures: [],
    sidebarOpen: false,
    detailsOpen: false,
    workLayout: null,
    disclosureRevision: 0,
  }
}

export function shellChromeFrom(partial?: Partial<ShellChromeSnapshot> | null): ShellChromeSnapshot {
  return { ...emptyShellChrome(), ...(partial || {}) }
}

/** One current destination. Progress status is only the fallback when the href misses every link. */
export function activeNavHref(links: readonly NavTarget[], snapshot: ShellChromeSnapshot): string | null {
  const href = snapshot.activeHref
  if (!href) return null
  if (links.some((link) => link.href === href)) return href
  const status = snapshot.progressStatus
  if (!status) return null
  const byStatus = links.find((link) => link.status === status)
  return byStatus ? byStatus.href : null
}

export function paletteShortcutHint(): string {
  try {
    const nav = navigator
    const platform = String(nav.platform || nav.userAgent || '')
    return t(/Mac|iPhone|iPad|iPod/.test(platform) ? 'shell.ribbon.paletteShortcutMac' : 'shell.ribbon.paletteShortcut')
  } catch {
    return t('shell.ribbon.paletteShortcut')
  }
}

function disclosureSpec(which: NavFamily): { prefKey: string } | null {
  const spec = window.PRKS_NAV_DISCLOSURES?.[which]
  if (!spec || !spec.prefKey) return null
  return spec
}

export function disclosureExpanded(which: NavFamily, route: ShellChromeRoute | null): boolean {
  return window.prksNavDisclosureExpanded?.(which, route) ?? false
}

export function disclosureContainsCurrent(which: NavFamily, route: ShellChromeRoute | null): boolean {
  return window.prksNavFamilyForcesOpen?.(which, route) ?? false
}

export function peopleToggleLabel(expanded: boolean): string {
  return expanded ? t('shell.nav.hidePeople') : t('shell.nav.showPeople')
}

/** The sync cue's accessible name, from the queued and conflicting counts. */
export function syncQueueLabel(queue: ShellSyncQueue): string {
  const parts: string[] = []
  if (queue.queued > 0) parts.push(t('shell.ribbon.changesQueued', { count: queue.queued }))
  if (queue.conflicts > 0) parts.push(t('shell.ribbon.changesNeedAttention', { count: queue.conflicts }))
  return parts.join('; ')
}

/** The name of the link to Files for Processing while files wait there. */
export function processingName(count: number | null): string | undefined {
  return count ? t('shell.nav.processingCount', { count }) : undefined
}

/**
 * Explicit preference flip. A collapsed tiled rail treats a full-row family
 * control as "open navigation", which expands rather than toggles.
 */
export function toggleNavDisclosure(which: NavFamily, route: ShellChromeRoute | null): void {
  const spec = disclosureSpec(which)
  if (!spec || typeof window.prksWriteNavExpandedPref !== 'function') return
  const fullRow = which !== 'people'
  const app = document.getElementById('app-container')
  const opensRail =
    fullRow &&
    !!app?.classList.contains('app-container--tiled') &&
    !document.body.classList.contains('prks-sidebar-open')
  if (opensRail) {
    if (typeof window.prksToggleSidebarDrawer === 'function') window.prksToggleSidebarDrawer(true)
    else window.prksOpenSidebarDrawer?.()
    window.prksWriteNavExpandedPref(spec.prefKey, true)
    return
  }
  const expandedNow = disclosureExpanded(which, route)
  window.prksWriteNavExpandedPref(spec.prefKey, !expandedNow)
}
