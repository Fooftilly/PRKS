import { inject, onBeforeUnmount, reactive, watch } from 'vue'
import { detailEditOwnerKey, useDetailEditLeave, type EditingFlag } from '../detail-edit-leave'

export interface AskTextOptions {
  message?: string
  defaultValue: string
  /** The text is the reader's own and not saved, although the field opens with it. */
  unsaved?: boolean
}

/** Shows the text in the page and answers what the reader saves, or `null` for a cancelled edit. */
export type AskText = (options: AskTextOptions) => Promise<string | null>

export interface TextEditState {
  open: boolean
  busy: boolean
  message: string
  /** Told again after a save that did not land. */
  again: boolean
  opened: string
  unsaved: boolean
  draft: string
}

const closed = (): TextEditState => ({ open: false, busy: false, message: '', again: false, opened: '', unsaved: false, draft: '' })

/** One text of a record that is edited in its page. The record's intent asks for it and saves it. */
export function useTextEdit(options: {
  flag: EditingFlag
  generation: () => number
  discardMessage: () => string
  /** The control that opened the editor, back in the page. */
  opener: () => HTMLElement | null | undefined
}) {
  const state = reactive(closed())
  const owner = inject(detailEditOwnerKey, null)
  const changed = () => state.open && !state.busy && (state.unsaved || state.draft !== state.opened)
  const leave = useDetailEditLeave(options.flag, changed, options.discardMessage)
  watch(state, leave.sync, { flush: 'sync' })
  let answer: ((text: string | null) => void) | null = null
  let running = 0
  /** The run that has not ended yet: its text can still be on the way. */
  let busyWith = 0

  /** Focus in a pane makes it the pane of the workspace, so a late answer takes none from another. */
  function inFocusedPane(): boolean {
    const focused = window.prksGetFocusedTabContext?.() as { tabId?: unknown } | null | undefined
    return !focused || !owner || String(focused.tabId) === String(owner.tabId)
  }

  function settle(text: string | null): void {
    const resolve = answer
    answer = null
    resolve?.(text)
  }
  function setFlag(on: boolean): void {
    if (owner?.ui) owner.ui[options.flag] = on
  }
  function end(): void {
    running += 1
    settle(null)
    if (!state.open) return
    Object.assign(state, closed())
    setFlag(false)
  }

  const ask = (run: number): AskText => ({ message = '', defaultValue, unsaved = false }) => {
    if (run !== running) return Promise.resolve(null)
    Object.assign(state, {
      open: true, busy: false, message, again: state.open, opened: defaultValue, unsaved, draft: defaultValue,
    })
    setFlag(true)
    leave.sync()
    return new Promise((resolve) => { answer = resolve })
  }

  async function run(edit: (ask: AskText) => Promise<void>): Promise<void> {
    if (state.open || (busyWith && busyWith === running)) return
    const mine = ++running
    busyWith = mine
    try {
      await edit(ask(mine))
    } finally {
      if (busyWith === mine) busyWith = 0
      if (mine === running) {
        end()
        requestAnimationFrame(() => {
          if (inFocusedPane() && (!document.activeElement || document.activeElement === document.body)) options.opener()?.focus({ preventScroll: true })
        })
      }
    }
  }

  function save(): void {
    if (!answer) return
    state.busy = true
    settle(state.draft)
  }
  async function cancel(): Promise<void> {
    if (state.busy || !(await leave.confirmDiscard())) return
    settle(null)
  }

  // The page of another record, or a newer copy of this one, has no use for the open text.
  watch(options.generation, end)
  onBeforeUnmount(end)
  return { state, run, save, cancel, inFocusedPane }
}
