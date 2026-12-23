/**
 * Save state of one note editing session: the one owner of what the session
 * typed, which save holds it, and what the editor may claim about it.
 *
 * A session numbers its edits (`editGeneration`) and its saves (tokens). A
 * save captures the edit generation it sends. Only the newest save may
 * settle the session: an older answer cannot overwrite the state of a newer
 * save or of newer typing. `committed` means the durable save path holds
 * exactly the text the session shows. The server may not have acknowledged
 * it yet: the save result's `pending` says so, not this state.
 *
 * Callers own the durable queue, recovery storage and the editor. They
 * change these fields only through the functions below.
 */

export type NoteSaveState = 'committed' | 'drafting' | 'saving' | 'blocked' | 'error'

/**
 * How a save ended: `saved` queued it; `scope_busy` met an earlier unsettled
 * save and waits for it (`blocked`); `retry` was not saved and is sent again
 * as a draft; `refused` is any other failure.
 */
export type NoteSaveOutcome = 'saved' | 'scope_busy' | 'retry' | 'refused'

const OUTCOMES: readonly NoteSaveOutcome[] = ['saved', 'scope_busy', 'retry', 'refused']

export interface NoteSave {
  text: string
  state: NoteSaveState
  editGeneration: number
  latestSaveToken: number
  latestSaveEditGeneration: number
  settledSaveToken: number
}

export interface NoteSaveView {
  state: NoteSaveState
  /** A save was sent and has not settled. */
  saving: boolean
  /** The text has typing that no settled save holds, or waits behind an earlier save. */
  drafting: boolean
  error: boolean
  /** The tab marker: the most urgent of error, saving and drafting. */
  tab: 'error' | 'saving' | 'drafting' | ''
}

const STATES: readonly NoteSaveState[] = ['committed', 'drafting', 'saving', 'blocked', 'error']

function count(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(name + ' is a non-negative safe integer')
  return value
}

function check(save: NoteSave): NoteSave {
  if (!save || typeof save.text !== 'string' || !STATES.includes(save.state)) {
    throw new TypeError('not a note save session')
  }
  count(save.editGeneration, 'editGeneration')
  count(save.latestSaveToken, 'latestSaveToken')
  count(save.latestSaveEditGeneration, 'latestSaveEditGeneration')
  count(save.settledSaveToken, 'settledSaveToken')
  if (save.settledSaveToken > save.latestSaveToken) throw new TypeError('a settled save is newer than the latest save')
  if (save.latestSaveEditGeneration > save.editGeneration) throw new TypeError('a save holds an edit not yet typed')
  return save
}

/**
 * The text an edit or a save holds: the Work note queue replaces a lone
 * surrogate with U+FFFD too. Loaded text stays as it is, because a refused
 * row is recognised by its exact text.
 */
export function noteText(text: string): string {
  return String(text).replace(/\p{Surrogate}/gu, '\ufffd')
}

export function createNoteSave(text: string): NoteSave {
  return {
    text: String(text),
    state: 'committed',
    editGeneration: 0,
    latestSaveToken: 0,
    latestSaveEditGeneration: 0,
    settledSaveToken: 0,
  }
}

/** The person typed `text`. */
export function editNote(save: NoteSave, text: string): number {
  check(save)
  save.text = noteText(text)
  save.editGeneration += 1
  save.state = 'drafting'
  return save.editGeneration
}

/**
 * Recovery storage gave this session `text` at `generation`. `blocked` keeps
 * it behind the earlier save it waited for. Edit numbers never go back.
 */
export function restoreNote(save: NoteSave, text: string, generation: number, state: 'drafting' | 'blocked'): void {
  check(save)
  if (state !== 'drafting' && state !== 'blocked') throw new TypeError('a restored note is drafting or blocked')
  save.text = noteText(text)
  save.editGeneration = Math.max(count(generation, 'generation'), save.editGeneration)
  save.state = state
}

/** The recovery lineage already numbered edits up to `generation`. */
export function continueEdits(save: NoteSave, generation: number): void {
  check(save)
  save.editGeneration = Math.max(save.editGeneration, count(generation, 'generation'))
}

/** A save of `text`, the newest edit. Returns its token. */
export function beginSave(save: NoteSave, text: string): number {
  check(save)
  if (noteText(text) !== save.text) save.editGeneration += 1
  save.text = noteText(text)
  save.latestSaveToken += 1
  save.latestSaveEditGeneration = save.editGeneration
  save.state = 'saving'
  return save.latestSaveToken
}

/**
 * The save `token` ended. Returns false, and changes nothing, when a newer
 * save took over. Newer typing keeps the session drafting whatever the
 * outcome.
 */
export function settleSave(save: NoteSave, token: number, outcome: NoteSaveOutcome): boolean {
  check(save)
  if (!OUTCOMES.includes(outcome)) throw new TypeError('unknown save outcome')
  if (token !== save.latestSaveToken || token <= save.settledSaveToken) return false
  save.settledSaveToken = token
  if (save.editGeneration > save.latestSaveEditGeneration || outcome === 'retry') save.state = 'drafting'
  else if (outcome === 'saved') save.state = 'committed'
  else if (outcome === 'scope_busy') save.state = 'blocked'
  else save.state = 'error'
  return true
}

/**
 * A session that carries a body another session of this tab saved. It
 * starts committed and keeps that save's token, so a later handoff can
 * prove the body was settled here.
 */
export function handOffNoteSave(from: NoteSave): NoteSave {
  check(from)
  if (from.state !== 'committed' || from.latestSaveToken !== from.settledSaveToken) {
    throw new TypeError('only a settled committed session hands off')
  }
  return { ...createNoteSave(from.text), latestSaveToken: from.settledSaveToken, settledSaveToken: from.settledSaveToken }
}

/**
 * Another save settled `text` as saved. A session with no save in flight
 * that shows exactly that text is committed. Returns whether it was.
 */
export function adoptConfirmed(save: NoteSave, text: string): boolean {
  check(save)
  if (saveInFlight(save) || save.text !== noteText(text)) return false
  save.state = 'committed'
  return true
}

/**
 * A blocked body cannot be re-sent: the save that blocked it may have
 * changed the note, and nothing local proves otherwise. It is not saved.
 */
export function abandonBlocked(save: NoteSave): void {
  check(save)
  if (save.state !== 'blocked') throw new TypeError('only a blocked note can be abandoned')
  save.state = 'error'
}

/** Whether a save is still in flight. */
export function saveInFlight(save: NoteSave): boolean {
  return check(save).latestSaveToken > save.settledSaveToken
}

/** What the editor and its tab may claim. A missing session is a clean editor. */
export function noteSaveView(save: NoteSave | null | undefined): NoteSaveView {
  if (!save) return { state: 'committed', saving: false, drafting: false, error: false, tab: '' }
  check(save)
  const saving = save.latestSaveToken > save.settledSaveToken
  const drafting = save.state === 'drafting' || save.state === 'blocked'
  const error = save.state === 'error'
  return {
    state: save.state,
    saving,
    drafting,
    error,
    tab: error ? 'error' : saving ? 'saving' : drafting ? 'drafting' : '',
  }
}
