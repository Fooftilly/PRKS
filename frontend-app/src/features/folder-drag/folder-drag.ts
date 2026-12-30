/**
 * Moves files by dragging their cards to a Folder in the tree (#2277). It is a
 * second way to the moves that the Folder window makes, for a pointer only.
 */
import { computed, onMounted, onScopeDispose, reactive, readonly, watch, type ComputedRef, type Ref } from 'vue'
import { draggable, dropTargetForElements, monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter'
import { disableNativeDragPreview } from '@atlaskit/pragmatic-drag-and-drop/element/disable-native-drag-preview'
import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import { showMessage } from '../undo/undo'

/** The pointer rests on a closed Folder this long before it opens. */
export const OPEN_FOLDER_MS = 600

export interface DraggedFiles {
  readonly ids: readonly string[]
  /** The name of the one file. */
  readonly title: string
  /** The Folder page that the files were taken from, when it shows all of them. */
  readonly folderId: string | null
}

export interface FolderTarget {
  readonly id: string
  readonly title: string
}

const state = reactive({
  files: null as DraggedFiles | null,
  target: null as (FolderTarget & { at: string }) | null,
  /** Why the Folder under the pointer does not take the files. */
  reason: '',
  x: 0,
  y: 0,
})
export const folderDrag = readonly(state)

const FILES = 'prks-files'
const FOLDER = 'prks-folder'

type Data = Record<string | symbol, unknown>
const isFiles = ({ source }: { source: { data: Data } }) => source.data.type === FILES
const targetOf = (targets: readonly { data: Data }[]) =>
  (targets.find(({ data }) => data.type === FOLDER)?.data.folder ?? null) as (FolderTarget & { at: string }) | null

function filesOf(card: HTMLElement, id: string, title: string): DraggedFiles {
  const page = window.prksContextFromElement?.(card)
  const route = page?.lastResolvedRoute
  const selected = window.prksWorkSelectionIsActive?.() ? window.prksWorkSelectionGetIds?.() ?? [] : []
  const ids = selected.includes(id) ? selected : [id]
  const here = new Set(ids.length > 1 && page?.root
    ? window.prksWorkListsIn?.(page.root).flatMap(list => list.works().map(work => work.id)) : ids)
  return {
    ids,
    title,
    folderId: route?.name === 'folder-detail' && ids.every(one => here.has(one)) ? route.params?.folderId ?? null : null,
  }
}

function reasonAgainst(files: DraggedFiles, folder: FolderTarget): string {
  if (files.folderId === folder.id) return t('folders.move.here')
  if (files.ids.length > 1 && window.prksOfflineRuntimeState?.() === 'offline') return t('folders.move.offline')
  return ''
}

async function moveOne(id: string, folder: FolderTarget): Promise<void> {
  if (await window.patchWorkFolder?.(id, folder.id, () => true, folder.title, true) === false) return
  // The card leaves the page, and a later change of the selection must not take it along.
  if (window.prksWorkSelectionIsActive?.() && window.prksWorkSelectionGetIds?.().includes(id)) window.prksWorkSelectionExit?.()
  void window.prksRepaintAfterUndo?.()
}

export async function moveFiles(files: DraggedFiles, folder: FolderTarget): Promise<void> {
  if (readOnly.value || reasonAgainst(files, folder)) return
  try {
    const [only] = files.ids
    if (files.ids.length === 1 && only) {
      await moveOne(only, folder)
      return
    }
    const answer = await window.prksWorkSelectionSubmitPayload?.(
      { work_ids: files.ids, action: 'move_folder', folder_id: folder.id }, { folder: folder.title })
    if (!answer?.ok) showMessage(answer?.error || t('bulk.updateFailed'))
  } catch (error) {
    showMessage(error instanceof Error && error.message ? error.message : t('bulk.updateFailed'))
  }
}

/** The link of a card carries its file. */
export function useFileDrag(link: Ref<HTMLElement | null>, file: () => { id: string, title: string }): void {
  /** A finger on a card scrolls the page or opens its menu. */
  let touch = false
  watch(link, (element, _before, onCleanup) => {
    if (!element) return
    const onPointerDown = (event: PointerEvent) => { touch = event.pointerType === 'touch' }
    element.addEventListener('pointerdown', onPointerDown)
    const stop = draggable({
      element,
      canDrag: () => !readOnly.value && !touch && !!file().id,
      getInitialData: () => ({ type: FILES, files: filesOf(element, file().id, file().title) }),
      onGenerateDragPreview: ({ nativeSetDragImage }) => disableNativeDragPreview({ nativeSetDragImage }),
    })
    onCleanup(() => {
      stop()
      element.removeEventListener('pointerdown', onPointerDown)
    })
  }, { immediate: true, flush: 'post' })
}

/** A row of a Folder tree takes files. `open` shows its subfolders. True while files are held over this row. */
export function useFolderDrop(
  row: Ref<HTMLElement | null>, folder: () => FolderTarget & { closed: boolean }, open: () => void,
): ComputedRef<boolean> {
  const at = newDomId()
  let opening: ReturnType<typeof setTimeout> | undefined
  const stopOpening = () => clearTimeout(opening)
  watch(row, (element, _before, onCleanup) => {
    if (!element) return
    const stop = dropTargetForElements({
      element,
      canDrop: isFiles,
      getData: () => ({ type: FOLDER, folder: { id: folder().id, title: folder().title, at } }),
      getDropEffect: () => 'move',
      onDragEnter: () => {
        stopOpening()
        if (folder().closed) opening = setTimeout(() => { if (folder().closed) open() }, OPEN_FOLDER_MS)
      },
      onDragLeave: stopOpening,
      onDrop: stopOpening,
    })
    onCleanup(() => {
      stopOpening()
      stop()
    })
  }, { immediate: true, flush: 'post' })
  return computed(() => state.target?.at === at && !state.reason)
}

function scroller(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

/** The part of the page that holds `tree` scrolls while files are held near its edge. */
export function useFolderDragScroll(tree: Ref<HTMLElement | null>): void {
  let stop: (() => void) | undefined
  onMounted(() => {
    const element = scroller(tree.value)
    if (element) stop = autoScrollForElements({ element, canScroll: isFiles })
  })
  onScopeDispose(() => stop?.())
}

export function watchFolderDrags(): () => void {
  const follow = (input: { clientX: number, clientY: number }) => {
    state.x = input.clientX
    state.y = input.clientY
  }
  const over = (targets: readonly { data: Data }[]) => {
    const folder = targetOf(targets)
    state.target = folder
    state.reason = folder && state.files ? reasonAgainst(state.files, folder) : ''
  }
  return monitorForElements({
    canMonitor: isFiles,
    onDragStart: ({ source, location }) => {
      state.files = source.data.files as DraggedFiles
      follow(location.current.input)
    },
    onDrag: ({ location }) => follow(location.current.input),
    onDropTargetChange: ({ location }) => {
      follow(location.current.input)
      over(location.current.dropTargets)
    },
    onDrop: ({ source, location }) => {
      const folder = targetOf(location.current.dropTargets)
      state.files = null
      over([])
      if (folder) void moveFiles(source.data.files as DraggedFiles, folder)
    },
  })
}
