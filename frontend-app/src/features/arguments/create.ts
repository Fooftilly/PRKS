import { t } from '../../i18n'
import { chooseForSameName } from '../../research-index/sameName'
import { defaultArgumentVerdict } from './match'
import type { ArgumentKind } from './types'

export interface ArgumentCreation {
  kind: ArgumentKind
  title: string
  /** What the new entry answers; its direction is `verdict`, or the default of its kind. */
  target?: { type: 'position' | 'argument'; id: string; verdict?: string }
  failure: { title: string; fallback: string }
  tabId: string | undefined
  /** Shows the record; the default is the pane of `tabId`. */
  open?: (hash: string) => void
  /** The page that asked still owns its pane. */
  current: () => boolean
}

export function argumentCreateFailure(kind: ArgumentKind): ArgumentCreation['failure'] {
  return kind === 'stance'
    ? { title: t('arguments.dialog.couldNotCreate.stance'), fallback: t('arguments.dialog.couldNotCreateFallback.stance') }
    : { title: t('arguments.dialog.couldNotCreate.argument'), fallback: t('arguments.dialog.couldNotCreateFallback.argument') }
}

function messageOf(err: unknown): string {
  return err && typeof err === 'object' && 'message' in err ? String((err as { message?: unknown }).message || '') : ''
}

/** One creation flow for an index, a response and a Position: name it, then open it (or the entry that has the name). */
export async function createArgumentEntry(request: ArgumentCreation): Promise<void> {
  const { kind, target, current } = request
  const prompt = window.prksPromptTextDialog
  if (typeof prompt !== 'function') return
  const name = String(await prompt({ title: request.title, requiredField: t('common.field.name'), okLabel: t('arguments.dialog.create') }) ?? '').trim()
  if (!name || !current()) return
  const choice = await chooseForSameName(name, window.fetchArguments, {
    title: t('arguments.dialog.sameNameTitle'),
    message: existing => t('arguments.dialog.sameNameMessage', { name: existing }),
  }, current)
  if (!choice) return
  let id = 'open' in choice ? choice.open : ''
  if (!id) {
    try {
      const create = window.createArgument
      if (typeof create !== 'function') throw new Error(request.failure.fallback)
      const created = await create({
        name,
        kind,
        ...(target && {
          targets: [{ type: target.type, id: target.id, verdict_id: target.verdict ?? defaultArgumentVerdict(kind) }],
        }),
      })
      id = created?.id ?? ''
    } catch (err) {
      if (!current()) return
      await window.prksAlertDialog?.({
        title: request.failure.title,
        // createArgument already words a durable failure for the user.
        message: messageOf(err).trim() || request.failure.fallback,
      })
      return
    }
  }
  if (!id || !current()) return
  if (!('open' in choice)) newEntry = id
  const hash = `#/arguments/${encodeURIComponent(id)}`
  if (request.open) request.open(hash)
  else window.prksNavigate?.(hash, { tabId: request.tabId })
}

/** The entry that was just created here, until its detail page shows. */
let newEntry = ''

/** Whether this detail page is the first one after its entry was created, so its form opens. */
export function takeNewArgumentEntry(id: string): boolean {
  if (newEntry === '' || newEntry !== id) return false
  newEntry = ''
  return true
}
