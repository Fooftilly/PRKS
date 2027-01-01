import { reactive } from 'vue'
import type { FilesOfWork, MoreFile, MoreFiles } from '../../api/more-files'

export interface HeldFiles {
  changed: number
  files: MoreFile[]
  /** The main file, which another one can replace. */
  main: string | null
}

/** One list for each source, so that every pane and the Details show the same files. */
const held = reactive(new Map<string, HeldFiles>())
/** The last answer about each source, when it was older than the list. */
const tooOld = new Map<string, { files: MoreFile[]; main?: string | null }>()

// A restored backup can be older than what is shown: its list counts whatever its time.
window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type !== 'epoch') return
  for (const [workId, now] of held) {
    const late = tooOld.get(workId)
    Object.assign(now, { changed: 0, ...(late && { files: late.files }), ...(late?.main !== undefined && { main: late.main }) })
  }
  tooOld.clear()
})

/** The files as the source's record brought them, or as a write answered them. A record can be read before a change and arrive after it. */
export function putFiles(workId: string, { changed, files }: MoreFiles, main?: string | null): HeldFiles {
  const now = held.get(workId)
  if (!now) held.set(workId, { changed, files, main: main ?? null })
  else if (changed >= now.changed) {
    Object.assign(now, { changed, files, ...(main !== undefined && { main }) })
    tooOld.delete(workId)
  } else tooOld.set(workId, { files, main })
  return held.get(workId)!
}

export function filesOfWork(work: Record<string, unknown>): void {
  const files = work.more_files as MoreFiles | null | undefined
  if (files) putFiles(String(work.id ?? ''), files, (work.primary_asset_id as string | null | undefined) ?? null)
}

export const putRead = (workId: string, { files, mainAssetId }: FilesOfWork) => putFiles(workId, files, mainAssetId)

export const heldFiles = (workId: string): HeldFiles | undefined => held.get(workId)

/** The file that a tab shows in place of the main one. */
const open = reactive(new Map<string, { workId: string; assetId: string }>())

/** What the user typed in the shown file, which goes with it. */
interface Typed {
  readonly dirty: () => boolean
  readonly confirmDiscard: () => Promise<boolean>
}
const typed = new Map<string, Typed>()

/** The pane of a file tells what it would lose. Returns the end of that. */
export function askBeforeLeaving(tabId: string, what: Typed): () => void {
  typed.set(tabId, what)
  return () => { if (typed.get(tabId) === what) typed.delete(tabId) }
}

function leave(tabId: string, then: () => void): void {
  const what = typed.get(tabId)
  if (!what?.dirty()) then()
  else void what.confirmDiscard().then((gone) => { if (gone) then() })
}

/** Asks about what is typed in the tab, and in every pane that shows the file: it closes there too. False when the user keeps something. */
export async function mayBecomeMain(tabId: string, assetId: string): Promise<boolean> {
  const tabs = new Set([tabId, ...[...open].flatMap(([id, shown]) => (shown.assetId === assetId ? [id] : []))])
  for (const id of tabs) {
    const what = typed.get(id)
    if (what?.dirty() && !await what.confirmDiscard()) return false
  }
  return true
}

/** The tabs and the files that wait while a file becomes the main one. */
const waiting = reactive(new Set<string>())

/** The panes that `mayBecomeMain` asked take no edits meanwhile: the answer closes them. */
export async function becomesMain<T>(tabId: string, assetId: string, run: () => Promise<T>): Promise<T> {
  waiting.add(tabId).add(assetId)
  try {
    return await run()
  } finally {
    waiting.delete(tabId)
    waiting.delete(assetId)
  }
}

export const waits = (tabId: string, assetId: string): boolean => waiting.has(tabId) || waiting.has(assetId)

export function openFile(tabId: string, workId: string, assetId: string): void {
  const shown = open.get(tabId)
  if (shown?.workId === workId && shown.assetId === assetId) return
  leave(tabId, () => { open.set(tabId, { workId, assetId }) })
}

/** Shows the main file again, and then runs `then`; neither when the user keeps what is typed. */
export function closeFile(tabId: string, then?: () => void): void {
  leave(tabId, () => {
    open.delete(tabId)
    then?.()
  })
}

/** Notes that fill the pane make room for its file. */
export function revealFile(workspace: Element | null | undefined): void {
  workspace?.dispatchEvent(new CustomEvent('prks:work-pdf-reveal', { detail: { shown: null, further: true } }))
}

/** Without a question: the page ends, or the user was asked. */
export function dropFile(tabId: string): void {
  open.delete(tabId)
}

export function shownFile(tabId: string, workId: string): MoreFile | null {
  const shown = open.get(tabId)
  if (shown?.workId !== workId) return null
  return held.get(workId)?.files.find((file) => file.asset_id === shown.assetId) ?? null
}
