/**
 * Per-pane Folder tree chrome. The owning TabContext (`ctx.ui.folderTree`) is
 * the expand/collapse owner. Main and Secondary do not share it. It survives
 * navigation inside the pane and dies with the tab.
 */

export interface FolderTreeChrome {
  expandedIds?: string[]
}

export interface FolderTreeChromeOwner {
  ui?: {
    folderTree?: FolderTreeChrome
  }
}

export interface FolderTreeChromeRead {
  readonly expandedIds: readonly string[]
}

export function readFolderTreeChrome(
  owner: FolderTreeChromeOwner | null | undefined,
): FolderTreeChromeRead {
  const stored = owner?.ui?.folderTree
  if (!stored) return { expandedIds: [] }
  const expandedIds = Array.isArray(stored.expandedIds)
    ? stored.expandedIds.map((id) => String(id))
    : []
  return { expandedIds }
}

function ensureChrome(owner: FolderTreeChromeOwner | null | undefined): FolderTreeChrome | null {
  if (!owner?.ui) return null
  if (!owner.ui.folderTree) owner.ui.folderTree = {}
  return owner.ui.folderTree
}

export function writeFolderTreeExpanded(
  owner: FolderTreeChromeOwner | null | undefined,
  expandedIds: readonly string[],
): void {
  const chrome = ensureChrome(owner)
  if (!chrome) return
  chrome.expandedIds = [...expandedIds].map((id) => String(id))
}
