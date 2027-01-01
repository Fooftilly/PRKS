/**
 * Wording for editor recovery. Recovery copies are never "saved": that word
 * is reserved for what the server acknowledged, and queued work keeps the
 * existing "waiting to sync" language.
 */
import { formatters, t } from '../../i18n'
import type { RecoveryCandidateView, RecoveryCurrentNote, RecoveryNoticeView } from './types'

export type RecoverySubject = 'researchNotes' | 'reminders' | 'note'
export type RecoveryEntity = 'work' | 'folder' | 'note'

export function noticeText(view: RecoveryNoticeView, subject: RecoverySubject): string {
  const sync = pendingSyncText(view)
  return sync ? `${draftsText(view, subject)} ${sync}` : draftsText(view, subject)
}

function draftsText(view: RecoveryNoticeView, subject: RecoverySubject): string {
  const complete = view.drafts - view.incomplete
  const count = view.drafts
  const text = {
    researchNotes: {
      one: () => t('editorRecovery.notice.researchNotes.one'),
      oneIncomplete: () => t('editorRecovery.notice.researchNotes.oneIncomplete'),
      many: () => t('editorRecovery.notice.researchNotes.many', { count }),
    },
    reminders: {
      one: () => t('editorRecovery.notice.reminders.one'),
      oneIncomplete: () => t('editorRecovery.notice.reminders.oneIncomplete'),
      many: () => t('editorRecovery.notice.reminders.many', { count }),
    },
    note: {
      one: () => t('editorRecovery.notice.note.one'),
      oneIncomplete: () => t('editorRecovery.notice.note.oneIncomplete'),
      many: () => t('editorRecovery.notice.note.many', { count }),
    },
  }[subject]
  if (count === 1) return view.incomplete ? text.oneIncomplete() : text.one()
  const head = text.many()
  if (!view.incomplete) return head
  const tail = complete ? t('editorRecovery.notice.someIncomplete', { count: view.incomplete }) : t('editorRecovery.notice.allIncomplete')
  return `${head} ${tail}`
}

function pendingSyncText(view: RecoveryNoticeView): string {
  if (view.pendingSync === 'queued') return t('editorRecovery.notice.otherQueued')
  if (view.pendingSync === 'unknown') return t('editorRecovery.notice.queueUnknown')
  return ''
}

export function unprotectedText(code: string): string {
  if (code === 'quota') return t('editorRecovery.notice.unprotected.quota')
  if (code === 'unavailable' || code === 'blocked') return t('editorRecovery.notice.unprotected.unavailable')
  return t('editorRecovery.notice.unprotected.writeFailed')
}

export function originText(c: Pick<RecoveryCandidateView, 'lineage' | 'samePane'>): string {
  switch (c.lineage) {
    case 'same-runtime-orphan':
      return c.samePane ? t('editorRecovery.origin.samePane') : t('editorRecovery.origin.otherPane')
    case 'dead-runtime':
      return t('editorRecovery.origin.closedTab')
    case 'self-live':
    case 'other-live':
      return t('editorRecovery.origin.live')
    default:
      return t('editorRecovery.origin.unknown')
  }
}

export function completenessText(c: Pick<RecoveryCandidateView, 'status' | 'body' | 'lineage'>): string {
  if (c.status === 'tail-missing') return t('editorRecovery.completeness.tailMissing')
  if (c.lineage === 'self-live' || c.lineage === 'other-live') return t('editorRecovery.completeness.beingEdited')
  return c.body === null ? t('editorRecovery.completeness.unreadable') : t('editorRecovery.completeness.complete')
}

export function reasonText(c: Pick<RecoveryCandidateView, 'reason' | 'typedOnRevision'>, entity: RecoveryEntity = 'work'): string {
  switch (c.reason) {
    case 'multiple-drafts':
      return t('editorRecovery.reason.multipleDrafts')
    case 'base-advanced':
      return c.typedOnRevision !== null
        ? t('editorRecovery.reason.baseAdvancedAt', { revision: String(c.typedOnRevision) })
        : t('editorRecovery.reason.baseAdvanced')
    case 'foreign-queue':
      return t('editorRecovery.reason.foreignQueue')
    case 'base-unverified':
      return t('editorRecovery.reason.baseUnverified')
    case 'library-restored':
      return t('editorRecovery.reason.libraryRestored')
    case 'queue-unknown':
      return t('editorRecovery.reason.queueUnknown')
    case 'ownership-unknown':
      return t('editorRecovery.reason.ownershipUnknown')
    case 'live-elsewhere':
      return t('editorRecovery.reason.liveElsewhere')
    case 'other-draft-live':
      return t('editorRecovery.reason.otherDraftLive')
    case 'tail-missing':
      return t('editorRecovery.reason.tailMissing')
    case 'body-missing':
      return t('editorRecovery.reason.bodyMissing')
    case 'dirty-session':
      if (entity === 'folder') return t('editorRecovery.reason.dirtySessionFolder')
      return entity === 'note' ? t('editorRecovery.reason.dirtySessionNote') : t('editorRecovery.reason.dirtySessionWork')
    case 'editor-dirty':
      return t('editorRecovery.reason.editorDirty')
    case 'saved':
      return t('editorRecovery.reason.saved')
    case 'queued':
      return t('editorRecovery.reason.queued')
    default:
      return t('editorRecovery.reason.restorable')
  }
}

export function pipelineText(state: string | null): string {
  switch (state) {
    case 'queued':
      return t('editorRecovery.pipeline.queued')
    case 'blocked':
      return t('editorRecovery.pipeline.blocked')
    case 'saving':
      return t('editorRecovery.pipeline.saving')
    case 'error':
      return t('editorRecovery.pipeline.error')
    case 'conflict':
      return t('editorRecovery.pipeline.conflict')
    default:
      return t('editorRecovery.pipeline.none')
  }
}

export function currentNoteText(current: RecoveryCurrentNote): string {
  const server = current.source === 'server'
  if (current.revision === null) {
    return server ? t('editorRecovery.current.serverNotLoaded') : t('editorRecovery.current.cachedNotLoaded')
  }
  const revision = String(current.revision)
  return server ? t('editorRecovery.current.serverRevision', { revision }) : t('editorRecovery.current.cachedRevision', { revision })
}

export function queueText(current: RecoveryCurrentNote): string {
  if (current.queue === 'unknown') return t('editorRecovery.queue.unknown')
  if (current.queue === 'none') return current.unsaved ? t('editorRecovery.queue.unsaved') : t('editorRecovery.queue.none')
  const count = current.queued
  return current.unsaved ? t('editorRecovery.queuedChangesAndUnsaved', { count }) : t('editorRecovery.queuedChanges', { count })
}

export function typedAtText(at: number): string {
  return formatters().dateTime(at) || t('editorRecovery.unknownTime')
}

export function lengthText(length: number): string {
  return t('editorRecovery.characters', { count: length })
}

export function failureText(code: string): string {
  switch (code) {
    case 'changed':
      return t('editorRecovery.failure.changed')
    case 'current-changed':
      return t('editorRecovery.failure.currentChanged')
    case 'stale':
      return t('editorRecovery.failure.stale')
    default:
      return t('editorRecovery.failure.other')
  }
}
