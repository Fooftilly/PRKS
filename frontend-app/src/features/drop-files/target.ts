/** The library page under the pointer, and what a drop on it fills in. */
export interface DropTarget {
  /** The visible part of the page that the files are for. */
  readonly box: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
  /** The tab of that page: a drag does not focus the pane it is over. */
  readonly tabId: string
  readonly folderId: string
  readonly folder: string
  /** Files for Processing: every file goes there, a single one too. */
  readonly queue: boolean
}

interface PaneContext {
  readonly lastResolvedRoute?: PaneRoute | null
  readonly getEntity?: (type: string) => { id?: unknown; title?: unknown } | null
}
interface PaneRoute {
  readonly name?: string
  readonly params?: Readonly<Record<string, string>>
}

const PAGES: readonly string[] = ['folders', 'folder-detail', 'recent', 'processing-files']

/** A page is longer than its pane, which scrolls it. */
function visibleBox(area: Element, pane: Element): DropTarget['box'] {
  const inner = area.getBoundingClientRect()
  const outer = pane.getBoundingClientRect()
  const left = Math.max(inner.left, outer.left)
  const top = Math.max(inner.top, outer.top)
  return { left, top, width: Math.min(inner.right, outer.right) - left, height: outer.bottom - top }
}

export function dropTarget(under: Element): DropTarget | null {
  const pane = under.closest('.prks-tile[data-prks-tab-id]')
  if (!pane) return null
  const context = window.prksOwnerTabContext?.(pane) as PaneContext | null | undefined
  const route = context?.lastResolvedRoute
  if (!route?.name || !PAGES.includes(route.name)) return null
  const folderId = route.name === 'folder-detail' ? route.params?.folderId ?? '' : ''
  const folder = folderId ? context?.getEntity?.('folder') : null
  return {
    box: visibleBox(pane.querySelector('.prks-folder-detail__main') ?? pane, pane),
    tabId: (pane as HTMLElement).dataset.prksTabId ?? '',
    folderId,
    folder: folder && String(folder.id) === folderId ? String(folder.title ?? '') : '',
    queue: route.name === 'processing-files',
  }
}

export interface DraggedFiles {
  /** 0 when the browser does not tell before the drop. */
  readonly count: number
  readonly pdf: boolean
  readonly pictures: boolean
}

export function draggedFiles(transfer: DataTransfer): DraggedFiles {
  const files = [...transfer.items].filter((item) => item.kind === 'file')
  const all = (kind: RegExp) => files.length > 0 && files.every((item) => kind.test(item.type))
  return { count: files.length, pdf: all(/^application\/pdf$/), pictures: all(/^image\//) }
}
