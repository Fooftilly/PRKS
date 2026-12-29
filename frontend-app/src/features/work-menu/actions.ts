import type { WorkMenuRequest } from '../../components/work-menu'
import type { WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { CitationExportError, exportCitations } from '../citations/export'
import { addWorkToProject } from '../projects/add-to-project'
import { projectActionMessage } from '../projects/records'
import type { ChangeStep } from '../undo/families'
import { saveValue } from '../undo/save'
import { queue, showChange, showMessage } from '../undo/undo'
import { setWorkStatus } from '../work/work-status'

export type MenuFile = Pick<WorkMenuRequest, 'id' | 'title' | 'href' | 'status' | 'work' | 'card'>

interface MenuTag {
  readonly id: string
  readonly name: string
}

interface TagChoice {
  readonly tag: MenuTag
  readonly present: boolean
}

/** What the Folder and Tags sheet of Select mode needs to change one file. */
export interface FileSheet {
  readonly id: string
  /** The tags that the file has now, by id. */
  readTags(): Promise<Set<string>>
  move(folderId: string, path: string): Promise<unknown>
  /** `saved` hears of each change that is safe, because a later one can fail. */
  saveTags(changes: readonly TagChoice[], saved: (tag: MenuTag, present: boolean) => void): Promise<void>
  /** The change is saved: the lists show it. */
  changed(): void
  returnFocus(): void
}

/** The card of the file now: a list can read its rows again while a menu or a window is open. */
function shownCard({ id, card }: Pick<MenuFile, 'id' | 'card'>): HTMLElement | undefined {
  if (card.isConnected) return card
  return [...document.querySelectorAll<HTMLElement>(CARD)].find((other) => other.dataset.workId === id)
}

export function focusCard(file: Pick<MenuFile, 'id' | 'card'>): void {
  shownCard(file)?.querySelector<HTMLElement>('.work-card__link')?.focus({ preventScroll: true })
}

const SETTLE_MS = 3000
const CARD = '.project-card--work-card'

/** The lists show the change. The focus stays on the card, or goes to the one that took its place. */
async function showInLists(file: MenuFile): Promise<void> {
  const page = file.card.closest('.prks-tab-root') ?? document
  const place = [...page.querySelectorAll(CARD)].indexOf(file.card)
  // A read that runs while the change is sent can answer without it. Offline, the lists add what waits.
  if (window.prksOfflineRuntimeState?.() === 'online') await window.prksSync?.settled?.(SETTLE_MS)
  await window.prksRepaintAfterUndo?.()
  if (document.activeElement && document.activeElement !== document.body) return
  const cards = [...page.querySelectorAll<HTMLElement>(CARD)]
  const card = cards.find((other) => other.dataset.workId === file.id) ?? cards[Math.min(place, cards.length - 1)]
  if (card) focusCard({ id: file.id, card })
}

export function openHere(file: MenuFile): void {
  const link = shownCard(file)?.querySelector<HTMLElement>('.work-card__link')
  if (link) link.click()
  else window.prksNavigate?.(file.href)
}

export function openFile(file: MenuFile, target: 'new-tab' | 'tile'): void {
  // A search result opens at its match in another tab too.
  const card = shownCard(file) ?? file.card
  const expect = (tabId: string) => window.prksExpectPlaceOfLink?.(card, tabId, true)
  void window.prksWorkspaceNavigate?.(file.href, {
    target, activate: false, title: file.title, ...(target === 'tile' ? { onTab: expect } : {}),
  }).then((tab) => { if (target === 'new-tab' && tab) expect((tab as { id: string }).id) })
}

export async function changeStatus(file: MenuFile, status: WorkStatus): Promise<void> {
  await setWorkStatus(file.id, status, { live: () => true, shown: () => [file.status] })
  // Also when nothing was saved: the card can show an older status than the server has.
  await showInLists(file)
}

async function readTags(id: string): Promise<Set<string>> {
  const options = (await window.prksReadWorkTagOptions?.(id))?.value as
    { assigned?: readonly { tag_id: string }[] } | undefined
  if (!options?.assigned || !window.prksEffectiveWorkTags) throw new Error('The tags of the file are not known.')
  const tags = options.assigned.map((row) => ({ id: row.tag_id }))
  const now = window.prksEffectiveWorkTags({ id, tags }, [...await queue()]) as MenuTag[]
  return new Set(now.map((tag) => tag.id))
}

async function saveTags(id: string, changes: readonly TagChoice[], saved: Parameters<FileSheet['saveTags']>[1]): Promise<void> {
  const steps: ChangeStep[] = []
  try {
    for (const { tag, present } of changes) {
      const step = await saveValue({ kind: 'tag', id, part: tag.id }, present, { context: tag })
      if (typeof step !== 'string') steps.push(step)
      saved(tag, present)
    }
  } catch (error) {
    const busy = (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode === 'scope_busy'
    throw new Error(t(busy ? 'sync.metadataEditor.stillSyncing' : 'workMenu.tagsFailed'), { cause: error })
  } finally {
    if (steps.length) showChange(tagChange(changes, steps))
  }
}

function tagChange(changes: readonly TagChoice[], steps: readonly ChangeStep[]): Parameters<typeof showChange>[0] {
  const [only] = steps
  const target = steps.length === 1 ? changes.find(({ tag }) => tag.id === only?.part)?.tag.name : undefined
  if (!target) return { text: t('undo.change.tagsChanged'), steps }
  return { text: t(only?.after ? 'undo.change.tagAdded' : 'undo.change.tagRemoved', { count: 1, target }), target, steps }
}

export function openSheet(file: MenuFile, kind: 'folder' | 'tags'): void {
  window.prksWorkSelectionOpenFileSheet?.({
    id: file.id,
    readTags: () => readTags(file.id),
    move: async (folderId, path) => window.patchWorkFolder?.(file.id, folderId, () => true, path),
    saveTags: (changes, saved) => saveTags(file.id, changes, saved),
    changed: () => { void showInLists(file) },
    returnFocus: () => focusCard(file),
  }, kind)
}

/** Whether the page that has the focus now still has it, with the same address. */
function samePage(): () => boolean {
  const page = () => {
    const tab = window.prksGetFocusedTabContext?.() as { tabId?: unknown, lastResolvedRoute?: { canonicalHash?: string } } | null | undefined
    return `${String(tab?.tabId ?? '')} ${tab?.lastResolvedRoute?.canonicalHash ?? ''}`
  }
  const from = page()
  return () => page() === from
}

export async function addToProject(file: MenuFile): Promise<void> {
  const title = t('workMenu.project')
  try {
    const answer = await addWorkToProject(file, undefined, samePage())
    if (answer === 'cancelled') return
    if (typeof answer === 'object') {
      const { project, steps } = answer
      if (steps.length) showChange({ text: t('workMenu.addedToProject', { project }), target: project, steps })
      else showMessage(t('workMenu.inProject', { project }))
      return
    }
    await window.prksAlertDialog?.({
      title, message: t(answer === 'none' ? 'workMenu.noProject' : 'passages.capture.projectsUnavailable'),
    })
  } catch (error) {
    await window.prksAlertDialog?.({ title, message: projectActionMessage(error, t('workMenu.projectFailed')) })
  }
}

export async function copyCitation(file: MenuFile): Promise<void> {
  try {
    await exportCitations([file.id], 'formatted')
    showMessage(t('workMenu.citationCopied'))
  } catch (error) {
    showMessage(error instanceof CitationExportError && error.message ? error.message : t('workMenu.citationFailed'))
  }
}

/** The link of a note to this file, with a label that cannot end the link or start code in it. */
export function noteLink(file: Pick<MenuFile, 'id' | 'title'>): string {
  const label = file.title.replace(/\s+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/\|/g, '/').replace(/`/g, "'").trim()
  return `[[work:${file.id}|${label}]]`
}

export async function copyNoteLink(file: MenuFile): Promise<void> {
  try {
    await window.prksCopyTextToClipboard?.(noteLink(file))
    showMessage(t('workMenu.linkCopied'))
  } catch {
    showMessage(t('common.status.copyFailed'))
  }
}

export function canSelect(): boolean {
  return !!window.prksWorkSelectionIsSupportedRoute?.(window.prksParseRoute?.(window.location.hash))
}

export function selectFile(file: MenuFile): void {
  window.prksWorkSelectionEnter?.()
  window.prksWorkSelectionToggle?.(file.id)
  shownCard(file)?.querySelector<HTMLElement>('.work-card__checkbox')?.focus({ preventScroll: true })
}

export async function deleteFile(file: MenuFile): Promise<void> {
  if (await window.prksDeleteListedWork?.(file.work, file.card)) await showInLists(file)
}
