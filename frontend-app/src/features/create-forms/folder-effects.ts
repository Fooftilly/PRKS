import { t } from '../../i18n'
import { showCreated } from '../undo/undo'

export interface FolderDraft {
  title: string
  description: string
  parentId: string
}

export interface PendingAttach {
  workId?: string
  tabId?: string
  generation?: number
  /** The Folder dialog opening this attach was made for (`openModal` stamps it). */
  modalOpening?: string
}

interface TabCtx {
  tabId?: string
  ui?: { workFolderEditing?: boolean }
  lastResolvedRoute?: { name?: string }
  route?: { name?: string }
}

interface FolderEffectsWindow {
  __prksPendingWorkFolderAttach?: PendingAttach | null
  closeModals?: () => void
  prksGetTabContext?: (tabId: string) => TabCtx | null
  prksCapturedWorkPanelStill?: (pending: PendingAttach | null | undefined) => boolean
  patchWorkFolder?: (workId: string, folderId: string, still: () => boolean) => Promise<unknown>
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  /** With a coherence token, also caches the answer as a server read of that generation. */
  fetchWorkDetails?: (workId: string, options?: { coherenceToken?: unknown }) => Promise<unknown>
  prksApplyOwnedWorkEntity?: (owner: TabCtx | null, workId: string, work: unknown) => boolean
  prksTabContextIsFocused?: (owner: TabCtx | null) => boolean
  updatePanelContent?: (tab: string) => void
  prksNavigate?: (hash: string, options?: { replace?: boolean; tabId?: string }) => void
}

function effectsWindow(): FolderEffectsWindow {
  return window as unknown as FolderEffectsWindow
}

/**
 * After `createFolder` resolves: attach the new folder to the Work that
 * opened the modal. From a Folder, open the new one. Any other page stays, and
 * a message leads to the new folder. The owner is the one captured when Save
 * was pressed.
 */
export async function finishFolderCreate(
  newFolderId: string,
  ownerCtx: unknown,
  stillOpening: () => boolean,
  pending: PendingAttach | null = null,
  title = '',
): Promise<void> {
  const w = effectsWindow()
  const owner = (ownerCtx || null) as TabCtx | null
  if (pending && pending.workId && typeof w.patchWorkFolder === 'function') {
    const attachWid = String(pending.workId)
    const opener = pending.tabId && w.prksGetTabContext ? w.prksGetTabContext(String(pending.tabId)) : null
    const still = () => typeof w.prksCapturedWorkPanelStill === 'function' && w.prksCapturedWorkPanelStill(pending)
    // Clear only this Save's attach; a newer opener may have set its own.
    if (w.__prksPendingWorkFolderAttach === pending) w.__prksPendingWorkFolderAttach = null
    w.closeModals?.()
    if (!still()) return
    let attachCoherenceToken: unknown = null
    try {
      attachCoherenceToken = await w.patchWorkFolder(attachWid, newFolderId, still)
    } catch (error) {
      if (still()) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : t('createForms.folder.assignFailed')
        await w.prksAlertMessage?.(message, t('common.dialogTitle.error'))
      }
    }
    if (!still()) return
    if (typeof w.fetchWorkDetails === 'function') {
      let work: unknown
      try {
        work = await w.fetchWorkDetails(attachWid, { coherenceToken: attachCoherenceToken ?? undefined })
      } catch {
        // The folder is attached; leave folder-edit mode and let the panel
        // re-read on its next refresh.
        if (!still()) return
        if (opener && opener.ui) opener.ui.workFolderEditing = false
        if (w.prksTabContextIsFocused?.(opener)) w.updatePanelContent?.('details')
        return
      }
      if (w.prksApplyOwnedWorkEntity?.(opener, attachWid, work)) {
        if (opener && opener.ui) opener.ui.workFolderEditing = false
        if (w.prksTabContextIsFocused?.(opener)) w.updatePanelContent?.('details')
      }
    }
    return
  }
  if (!stillOpening()) return
  w.closeModals?.()
  const ownerRoute = owner && (owner.lastResolvedRoute || owner.route)
  const page = `#/folders/${encodeURIComponent(newFolderId)}`
  if (ownerRoute?.name !== 'folders' && ownerRoute?.name !== 'folder-detail') {
    showCreated(t('createForms.folder.created', { target: title }), title, { label: t('createForms.folder.open'), href: page, tabId: owner?.tabId })
    return
  }
  if (typeof w.prksNavigate !== 'function') return
  // The tab that saved may have closed while the create resolved. Navigation
  // would then fall back to whichever tab has focus, so drop it instead.
  if (owner && owner.tabId && typeof w.prksGetTabContext === 'function' && !w.prksGetTabContext(owner.tabId)) {
    return
  }
  const tabOption = owner && owner.tabId ? { tabId: owner.tabId } : {}
  // Saved from the Folder Library root: the library already lists the new folder.
  if (ownerRoute.name === 'folders') {
    w.prksNavigate('#/folders', { replace: true, ...tabOption })
    return
  }
  w.prksNavigate(page, tabOption)
}
