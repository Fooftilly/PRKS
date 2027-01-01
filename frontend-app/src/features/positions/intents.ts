import { t } from '../../i18n'
import type { InjectionKey } from 'vue'
import { argumentCreateFailure, createArgumentEntry } from '../arguments/create'
import type { ArgumentKind } from '../arguments/types'
import { oneDialogPerOwner, openWhenFree } from '../concepts/intents'
import type { AskText } from '../research-text/text-edit'
import { createPositionEntry } from './create'
import type { PositionDetail } from './types'

/** Owning TabContext fields Position intents need. Not a second route model. */
export interface PositionIntentOwner {
  tabId?: string
  generation?: number
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
  ui?: { positionEditing?: boolean }
}

export interface PositionIntents {
  create(): Promise<void>
  rename(position: PositionDetail): Promise<void>
  /** `ask` shows the text in the page of the Position. */
  editDescription(position: PositionDetail, ask: AskText): Promise<void>
  remove(position: PositionDetail): Promise<void>
  createArgument(position: PositionDetail, kind: ArgumentKind): Promise<void>
  viewGraph(position: PositionDetail): void
}

export const positionIntentsKey: InjectionKey<PositionIntents> = Symbol('prks-position-intents')

function ownsIndex(owner: PositionIntentOwner | null | undefined, generation: number): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!(route && route.name === 'positions')
}

function ownsDetail(owner: PositionIntentOwner | null | undefined, generation: number, positionId: string): boolean {
  const owns = window.prksTabContextOwnsEntityRoute
  if (typeof owns === 'function') return owns(owner, generation, 'position', positionId, 'position-detail')
  return !!(owner && typeof owner.isCurrent === 'function' && owner.isCurrent(generation))
}

function messageOf(err: unknown): string {
  return err && typeof err === 'object' && 'message' in err ? String((err as { message?: unknown }).message || '') : ''
}

/** The value another tab or device saved since the editor opened, or `null` for any other failure. */
function changedElsewhere(err: unknown): string | null {
  const { code, current } = (err ?? {}) as { code?: unknown; current?: unknown }
  return code === 'changed_elsewhere' && typeof current === 'string' ? current : null
}

interface FieldEdit {
  ask: AskText
  failure: string
}

const NOTICE_PREVIEW_CHARS = 280

function changedNotice(current: string): string {
  const text = current.trim()
  if (!text) return t('positions.dialog.changedElsewhereEmpty')
  return t('positions.dialog.changedElsewhere', {
    current: text.length > NOTICE_PREVIEW_CHARS ? `${text.slice(0, NOTICE_PREVIEW_CHARS)}…` : text,
  })
}

/**
 * Typed intents → existing durable Position APIs and navigation helpers.
 * No network reads, no TanStack mutations, no second durable queue.
 */
export function browserPositionIntents(
  owner: PositionIntentOwner | null | undefined,
  generation: number,
): PositionIntents {
  /* Save is measured against the value this prompt opened on. A newer one is
   * shown with the draft kept, and the next Save replaces it on purpose. */
  async function editField(position: PositionDetail, field: 'name' | 'description', { ask, failure }: FieldEdit): Promise<void> {
    const update = window.updatePosition
    if (typeof update !== 'function') return
    const current = () => ownsDetail(owner, generation, position.id)
    let shown = position[field]
    let draft = shown
    let message = ''
    let reopened = false
    for (;;) {
      const next = await ask({ message, defaultValue: draft, unsaved: draft !== shown })
      if (!current()) return
      const cancelled = next == null || (field === 'name' && !next.trim())
      if (cancelled || next === shown) {
        if (reopened) refreshDetail(position.id)
        return
      }
      try {
        await update(position.id, { [field]: next }, { shown: { [field]: shown } })
        refreshDetail(position.id)
        return
      } catch (err) {
        draft = next
        const latest = changedElsewhere(err)
        if (latest == null) {
          message = messageOf(err) || failure
          continue
        }
        reopened = true
        shown = latest
        message = changedNotice(latest)
      }
    }
  }

  /* A reconnect refresh would end this page's generation, and what the user typed with it. */
  async function holdRefresh(run: () => Promise<void>): Promise<void> {
    const ui = owner?.ui
    if (ui) ui.positionEditing = true
    try {
      await run()
    } finally {
      if (ui && owner?.isCurrent?.(generation)) ui.positionEditing = false
    }
  }

  function refreshDetail(positionId: string): void {
    if (!ownsDetail(owner, generation, positionId)) return
    window.prksNavigate?.(`#/positions/${encodeURIComponent(positionId)}`, { replace: true, tabId: owner?.tabId })
  }

  /* A finished edit navigates, which ends this generation and any dialog of it still open. */
  const alone = (run: () => Promise<void>) => oneDialogPerOwner(owner, generation, () => holdRefresh(run))

  const intents: PositionIntents = {
    rename: position => editField(position, 'name', {
      ask: options => openWhenFree(() => ownsDetail(owner, generation, position.id), async () => (
        await window.prksPromptTextDialog?.({
          ...options,
          title: t('positions.dialog.renameTitle'),
          okLabel: t('common.action.save'),
        }) ?? null
      )),
      failure: t('positions.dialog.couldNotRename'),
    }),

    editDescription: (position, ask) => editField(position, 'description', {
      ask,
      failure: t('positions.dialog.couldNotSaveDescription'),
    }),

    async remove(position) {
      const alertFn = window.prksAlertDialog
      if (position.arguments.length) {
        await alertFn?.({
          title: t('positions.dialog.cannotDelete'),
          message: t('positions.dialog.stillTargeted', { count: position.arguments.length }),
        })
        return
      }
      const confirmed = await window.prksConfirmDestructive?.({
        title: t('positions.dialog.deleteTitle'),
        message: t('positions.dialog.deleteMessage'),
        confirmLabel: t('common.action.delete'),
      })
      const remove = window.deletePosition
      if (!confirmed || typeof remove !== 'function' || !ownsDetail(owner, generation, position.id)) return
      try {
        await remove(position.id, position.name)
        if (ownsDetail(owner, generation, position.id)) {
          window.prksNavigate?.('#/positions', { replace: true, tabId: owner?.tabId })
        }
      } catch (err) {
        if (!ownsDetail(owner, generation, position.id)) return
        await alertFn?.({
          title: t('positions.dialog.cannotDelete'),
          message: messageOf(err) || t('positions.dialog.couldNotDelete'),
        })
      }
    },

    createArgument: (position, kind) => createArgumentEntry({
      kind,
      title: kind === 'stance' ? t('positions.detail.newStance') : t('positions.detail.newArgument'),
      target: { type: 'position', id: position.id },
      failure: argumentCreateFailure(kind),
      tabId: owner?.tabId,
      current: () => ownsDetail(owner, generation, position.id),
    }),

    create: () => createPositionEntry({
      current: () => ownsIndex(owner, generation),
      open: hash => window.prksNavigate?.(hash, { tabId: owner?.tabId }),
    }),

    viewGraph(position) {
      if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return
      const focusHash = window.prksGraphFocusHash
      const hash =
        typeof focusHash === 'function'
          ? focusHash('position', position.id)
          : `#/graph?focus=${encodeURIComponent(`position:${position.id}`)}`
      if (typeof window.prksNavigate === 'function') {
        window.prksNavigate(hash, { tabId: owner.tabId })
      }
    },
  }
  return {
    ...intents,
    create: () => holdRefresh(intents.create),
    rename: position => alone(() => intents.rename(position)),
    editDescription: (position, ask) => alone(() => intents.editDescription(position, ask)),
    remove: position => alone(() => intents.remove(position)),
    createArgument: (position, kind) => alone(() => intents.createArgument(position, kind)),
  }
}
