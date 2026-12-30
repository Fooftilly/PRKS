/**
 * Decisions over stored named workspaces, apart from the IndexedDB and
 * localStorage I/O of `frontend/js/workspace-persistence.js`. That module
 * reads the values inside its readwrite transaction, asks these functions,
 * and writes what they decide in the same transaction.
 */

/** The page and per-page sequence number that wrote a change. */
export interface Writer {
  readonly page: string
  readonly seq: number
}

/** A stored record as a decision sees it. `archives` counts how often it was archived. */
export type StoredState =
  | { readonly kind: 'missing' | 'damaged' }
  | {
      readonly kind: 'live' | 'archived'
      readonly archives: number
      readonly writer: Writer
      readonly rev: number
      /** It takes no change of an open layout. */
      readonly locked?: boolean
    }

/** A change a page owes a workspace: made at archive count `archives` over revision `base`. */
export interface Change {
  readonly archives: number
  readonly base: number
  readonly writer: Writer
}

export type ChangeDecision =
  | { readonly outcome: 'kept' | 'ended' }
  | { readonly outcome: 'owed'; readonly store: boolean }
  | { readonly outcome: 'stale'; readonly rev: number }
  | { readonly outcome: 'saved'; readonly rev: number; readonly write: boolean }

/** A change applies over the revision it was made on, or over an earlier change of its own page. */
export function changeApplies(state: { readonly writer: Writer; readonly rev: number }, writer: Writer, base: number): boolean {
  if (state.writer.page === writer.page) return state.writer.seq < writer.seq
  return state.rev === base
}

/** Whether the change a damaged record could not take (`owed`, null when unusable) now applies to the record. */
export function obligationApplies(state: StoredState, owed: Change | null): boolean {
  return state.kind === 'live' && !state.locked && owed !== null && owed.archives === state.archives && changeApplies(state, owed.writer, owed.base)
}

/**
 * Change `change` to a live, archived or missing record. It applies while the
 * record is unarchived, of the change's archive count, and nobody else saved
 * since revision `base`. A locked record keeps its layout, and the change is over.
 */
export function decideChange(state: StoredState, change: Change): ChangeDecision {
  if (state.kind !== 'live' || state.archives !== change.archives) return { outcome: 'ended' }
  if (state.locked) return { outcome: 'saved', rev: state.rev, write: false }
  if (!changeApplies(state, change.writer, change.base)) {
    return state.writer.page === change.writer.page ? { outcome: 'saved', rev: state.rev, write: false } : { outcome: 'stale', rev: state.rev }
  }
  return { outcome: 'saved', rev: state.rev + 1, write: true }
}

/**
 * Change `change` to a damaged record, beside the change stored for it
 * (`owed`, null when there is none or it is unusable). A replay leaves the
 * change in place; its own page stores it as the record's obligation.
 */
export function decideDamagedChange(change: Change, owed: Change | null, replay: boolean): ChangeDecision {
  if (replay) return { outcome: 'kept' }
  if (owed) {
    // A stored change of a later archive count proves the workspace was archived since this change's link.
    if (owed.archives > change.archives) return { outcome: 'ended' }
    if (owed.archives === change.archives) {
      if (owed.writer.page === change.writer.page && owed.writer.seq >= change.writer.seq) return { outcome: 'owed', store: false }
      // As for a record: the change made over the newer revision wins, and the first one on a tie.
      if (owed.writer.page !== change.writer.page && owed.base >= change.base) return { outcome: 'stale', rev: owed.base }
    }
  }
  return { outcome: 'owed', store: true }
}

/** A page's link to the workspace its open layout autosaves into. */
export interface Link {
  readonly archives: number
  readonly rev: number
}

/** What a read of the linked workspace means for the link: it ends, or it holds at a revision. */
export function observeLink(link: Link, state: StoredState): { readonly ends: true } | { readonly ends: false; readonly rev: number } {
  if (state.kind === 'damaged') return { ends: false, rev: link.rev }
  if (state.kind !== 'live' || state.archives !== link.archives) return { ends: true }
  return { ends: false, rev: Math.max(link.rev, state.rev) }
}

/** The archive count a record takes when it is archived (`archived`) or restored. */
export function archivesAfter(archives: number, wasArchived: boolean, archived: boolean): number {
  return archives + (archived && !wasArchived ? 1 : 0)
}

/** A link a switch set aside: restored, it rests on that link's archive count and revision. */
export interface SetAside extends Link {
  /** The shape of the layout open when it was set aside; null when none was readable. */
  readonly shape: string | null
}

export type SwitchLink =
  | { readonly linked: false }
  | {
      readonly linked: true
      readonly archives: number
      readonly rev: number
      /** Whether the open layout is written to the workspace as a change. */
      readonly stage: boolean
    }

/**
 * The link a switch to a workspace makes. `state` is the record read in a
 * transaction (null when unread), `aside` the link a cancelled switch returns
 * to, `checked` the record revision and archive count the open layout came
 * from, `liveShape` the shape of the open layout (null when there is none) and
 * `held` whether the record already holds the open layout.
 */
export function decideSwitchLink(
  state: StoredState | null,
  aside: SetAside | null,
  checked: { readonly revision: number; readonly archives: number } | null,
  liveShape: string | null,
  held: boolean,
): SwitchLink {
  if ((!state || state.kind === 'damaged') && aside) {
    // Unread or damaged, the record cannot show its archive count: the link rests on the one set aside, and the next change checks it.
    return { linked: true, archives: aside.archives, rev: aside.rev, stage: liveShape !== null && !!aside.shape && liveShape !== aside.shape }
  }
  if (!state && checked) return { linked: true, archives: checked.archives, rev: checked.revision, stage: liveShape !== null }
  if (!state || state.kind !== 'live') return { linked: false }
  const expected = aside ? aside.archives : checked ? checked.archives : state.archives
  if (state.archives !== expected) return { linked: false }
  // The open layout came from a revision the record may have left since: a save made meanwhile is not replaced.
  const rev = aside ? aside.rev : checked && !held ? Math.min(checked.revision, state.rev) : state.rev
  // A switch may commit a layout the workspace does not hold (a skipped tab); a cancelled one writes only a layout changed while it waited.
  const stage = liveShape !== null && (aside ? !!aside.shape && liveShape !== aside.shape : !held)
  return { linked: true, archives: state.archives, rev, stage }
}
