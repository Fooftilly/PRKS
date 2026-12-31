import { shorten } from '../../components/drawn-cover'
import { t } from '../../i18n'
import type { ChangeStep } from './families'

/** The message does not wait longer for the numbers of the Library. */
const WAIT_MS = 600
/** A title can have thousands of letters. */
const TITLE = 80

export function finishesFiles(steps: readonly ChangeStep[]): boolean {
  return steps.length > 0 && steps.every((step) => step.kind === 'status' && step.after === 'Completed')
}

async function readFiles(): Promise<readonly { id?: unknown; title?: unknown; status?: unknown }[]> {
  return await window.prksWorksWithStatus?.() ?? []
}

/** Which files are on the shelf now, and how much of the Library is read. Null when this device does not know it in time. */
export async function shelfSentence(steps: readonly ChangeStep[]): Promise<string | null> {
  const files = await Promise.race([
    readFiles().catch(() => []),
    new Promise<null>((resolve) => { setTimeout(resolve, WAIT_MS, null) }),
  ])
  if (!files?.length) return null
  const now = new Set(steps.map((step) => step.id))
  const known = files.filter((file) => now.has(String(file.id)))
  // An older copy of the list misses a file that came later: its numbers are wrong.
  if (known.length < now.size) return null
  const title = now.size === 1 ? known[0]!.title : ''
  const read = files.filter((file) => file.status === 'Completed' || now.has(String(file.id))).length
  const shelf = title ? t('undo.finished.one', { title: shorten(String(title), TITLE) }) : t('undo.finished.files', { count: now.size })
  return `${shelf} ${t('undo.finished.read', { count: files.length, read })}`
}
