/**
 * Browser leave warning for unsaved editor drafts (#590, #1553).
 *
 * An editor holds the guard under its own key, `<editor>:<tab id>`, while its
 * draft is dirty, and releases it when the draft is clean or the editor
 * closes. A TabContext teardown releases every hold of its tab. The `beforeunload`
 * listener is on the window only while a hold remains. It asks each hold
 * again, so a hold whose draft is clean or whose owner went away without a
 * release never warns. Such a hold stays: a leave the user cancels leaves the
 * draft open for more edits. A warning is all it does: nothing is kept across the
 * reload, and the drafts stay runtime-only TabContext state (DESIGN.md).
 *
 * In-app leave stays with `tab-leave.ts` and its styled confirmation.
 */

type StillDirty = () => boolean

export interface PageLeaveGuard {
  /** Warns for `key` while `stillDirty` answers true, until its release; a second hold replaces the first. */
  hold(key: string, stillDirty: StillDirty): void
  release(key: string): void
  /** Releases every hold of one tab. */
  releaseTab(tabId: string): void
  /** Whether an editor of one tab holds text that a repaint of the page would drop. */
  hasUnsaved(tabId: string): boolean
  /** Holds or releases `key` by `dirty`. */
  sync(key: string, dirty: boolean, stillDirty: StillDirty): void
  held(): string[]
  /** Whether an editor of that tab holds text that is not saved. */
  unsaved(tabId: string): boolean
}

export function createPageLeaveGuard(win: Pick<Window, 'addEventListener' | 'removeEventListener'>): PageLeaveGuard {
  const holds = new Map<string, StillDirty>()
  let bound = false

  function stillDirty(check: StillDirty): boolean {
    try {
      return check()
    } catch {
      return false
    }
  }

  function onBeforeUnload(event: BeforeUnloadEvent) {
    if (![...holds.values()].some(stillDirty)) return
    event.preventDefault()
    // Older browsers show the warning only when returnValue is set.
    event.returnValue = ''
  }

  function bind() {
    if (holds.size && !bound) {
      win.addEventListener('beforeunload', onBeforeUnload)
      bound = true
    } else if (!holds.size && bound) {
      win.removeEventListener('beforeunload', onBeforeUnload)
      bound = false
    }
  }

  return {
    hold(key, check) {
      holds.set(key, check)
      bind()
    },
    release(key) {
      holds.delete(key)
      bind()
    },
    releaseTab(tabId) {
      const suffix = ':' + tabId
      for (const key of [...holds.keys()]) if (key.endsWith(suffix)) holds.delete(key)
      bind()
    },
    hasUnsaved: (tabId) => [...holds].some(([key, check]) => key.endsWith(':' + tabId) && stillDirty(check)),
    sync(key, dirty, check) {
      if (dirty) this.hold(key, check)
      else this.release(key)
    },
    held: () => [...holds.keys()],
    unsaved: (tabId) => [...holds].some(([key, check]) => key.endsWith(':' + tabId) && stillDirty(check)),
  }
}

let guard: PageLeaveGuard | null = null

export function pageLeaveGuard(): PageLeaveGuard {
  if (!guard) guard = createPageLeaveGuard(window)
  return guard
}

export function resetPageLeaveGuardForTests(): void {
  if (guard) for (const key of guard.held()) guard.release(key)
}

export function registerPageLeaveGuardBridge(root: Window & typeof globalThis): void {
  const target = root as Window & {
    prksSyncPageLeave?: (key: string, dirty: boolean, stillDirty: StillDirty) => void
    prksReleasePageLeave?: (key: string) => void
    prksReleasePageLeaveTab?: (tabId: string) => void
    prksTabHasUnsavedEdit?: (tabId: string) => boolean
  }
  target.prksSyncPageLeave = (key, dirty, stillDirty) => pageLeaveGuard().sync(key, dirty, stillDirty)
  target.prksReleasePageLeave = (key) => pageLeaveGuard().release(key)
  target.prksReleasePageLeaveTab = (tabId) => pageLeaveGuard().releaseTab(tabId)
  target.prksTabHasUnsavedEdit = (tabId) => pageLeaveGuard().hasUnsaved(tabId)
}
