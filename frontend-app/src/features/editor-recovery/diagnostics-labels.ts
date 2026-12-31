/**
 * Wording for Settings → Diagnostics editor recovery drafts (#466 slice 5).
 * Same rules as `labels.ts`: a recovery copy is never "saved".
 */
import type {
  DiagnosticsDraft,
  DiagnosticsEmergency,
  DiagnosticsUnreadableEmergency,
  DiagnosticsUnreadableRecord,
  DiscardResult,
  RecoveryInventory,
  TextResult,
} from '../../lifecycle/editor-recovery/diagnostics'
import { fileSizeText } from '../../domain/labels'
import { t } from '../../i18n'
import { lengthText } from './labels'

type Lineage = DiagnosticsDraft['lineage']

export function kindText(kind: string | null, entityType: string | null): string {
  if (entityType === 'note') return t('editorRecovery.diagnostics.kind.note')
  if (kind === 'work-research-note') return t('editorRecovery.diagnostics.kind.researchNotes')
  if (kind === 'work-private-note') return t('editorRecovery.diagnostics.kind.workReminders')
  if (kind === 'folder-private-note') return t('editorRecovery.diagnostics.kind.folderReminders')
  if (kind === 'project-record') return t('editorRecovery.diagnostics.kind.projectRecord')
  if (entityType === 'folder') return t('editorRecovery.diagnostics.kind.folderDraft')
  return t('editorRecovery.diagnostics.kind.editorDraft')
}

export function entityText(entityType: string | null, entityId: string | null): string {
  if (entityType === 'folder') {
    return entityId ? t('editorRecovery.diagnostics.entity.folder', { id: entityId }) : t('editorRecovery.diagnostics.entity.folderUnknown')
  }
  if (entityType === 'project') {
    return entityId ? t('editorRecovery.diagnostics.entity.project', { id: entityId }) : t('editorRecovery.diagnostics.entity.projectUnknown')
  }
  if (entityType === 'note') {
    return entityId ? t('editorRecovery.diagnostics.entity.note', { id: entityId }) : t('editorRecovery.diagnostics.entity.noteUnknown')
  }
  if (entityType === 'work') {
    return entityId ? t('editorRecovery.diagnostics.entity.work', { id: entityId }) : t('editorRecovery.diagnostics.entity.workUnknown')
  }
  return entityId ? t('editorRecovery.diagnostics.entity.item', { id: entityId }) : t('editorRecovery.diagnostics.entity.itemUnknown')
}

/** Same-app link to the entity the draft was typed for, or null when it cannot be named. */
export function entityHref(entityType: string | null, entityId: string | null): string | null {
  if (!entityId) return null
  if (entityType === 'work') return '#/works/' + encodeURIComponent(entityId)
  if (entityType === 'note') return '#/notes/' + encodeURIComponent(entityId)
  if (entityType === 'folder') return '#/folders/' + encodeURIComponent(entityId)
  if (entityType === 'project') return '#/projects/' + encodeURIComponent(entityId)
  return null
}

export function diagnosticsOriginText(lineage: Lineage): string {
  switch (lineage) {
    case 'self-live':
    case 'other-live':
      return t('editorRecovery.diagnostics.origin.live')
    case 'same-runtime-orphan':
      return t('editorRecovery.diagnostics.origin.closedEditor')
    case 'dead-runtime':
      return t('editorRecovery.diagnostics.origin.closedTab')
    default:
      return t('editorRecovery.diagnostics.origin.unknown')
  }
}

export function draftStateText(d: Pick<DiagnosticsDraft, 'status' | 'lineage'>): string {
  if (d.lineage === 'self-live' || d.lineage === 'other-live') return t('editorRecovery.diagnostics.state.beingEdited')
  return d.status === 'tail-missing' ? t('editorRecovery.diagnostics.state.tailMissing') : t('editorRecovery.diagnostics.state.complete')
}

/** Flags worth a glance, never reasons anything was removed. */
export function draftFlags(d: DiagnosticsDraft): string[] {
  const flags: string[] = []
  if (d.earlierLibrary) flags.push(t('editorRecovery.diagnostics.flag.earlierLibrary'))
  if (d.superseded) flags.push(t('editorRecovery.diagnostics.flag.superseded'))
  if (d.deletedHere) flags.push(t('editorRecovery.diagnostics.flag.deletedHere'))
  if (d.fromEmergency) flags.push(t('editorRecovery.diagnostics.flag.fromEmergency'))
  if (d.old) flags.push(t('editorRecovery.diagnostics.flag.old'))
  return flags
}

export function unreadableRecordText(u: Pick<DiagnosticsUnreadableRecord, 'reason'>): string {
  return u.reason === 'newer-version'
    ? t('editorRecovery.diagnostics.unreadable.newerVersion')
    : t('editorRecovery.diagnostics.unreadable.damaged')
}

export function emergencyText(e: Pick<DiagnosticsEmergency, 'lineage' | 'bodyLength'>): string {
  if (e.bodyLength === null) return t('editorRecovery.diagnostics.emergency.textMissing')
  if (e.lineage === 'self-live' || e.lineage === 'other-live') return t('editorRecovery.diagnostics.emergency.held')
  return t('editorRecovery.diagnostics.emergency.captured')
}

export function unreadableEmergencyText(u: Pick<DiagnosticsUnreadableEmergency, 'reason'>): string {
  switch (u.reason) {
    case 'read-failed':
      return t('editorRecovery.diagnostics.unreadable.readFailed')
    case 'newer-version':
      return t('editorRecovery.diagnostics.unreadable.newerVersion')
    default:
      return t('editorRecovery.diagnostics.unreadable.damagedEmergency')
  }
}

export function storageText(inv: Pick<RecoveryInventory, 'storage'>): string | null {
  switch (inv.storage) {
    case 'unavailable':
    case 'blocked':
      return t('editorRecovery.diagnostics.storage.unavailable')
    case 'failed':
      return t('editorRecovery.diagnostics.storage.failed')
    default:
      return null
  }
}

function approxSize(bytes: number): string {
  if (bytes < 1024) return fileSizeText(bytes, 'B')
  if (bytes < 1024 * 1024) return fileSizeText(Math.round(bytes / 1024), 'KB')
  return fileSizeText(bytes / (1024 * 1024), 'MB', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
}

export function summaryText(inv: RecoveryInventory): string {
  const count = inv.drafts.length + inv.emergency.length + inv.unreadable.length + inv.unreadableEmergency.length
  if (!count) return t('editorRecovery.diagnostics.summary.none')
  const params = { count, size: approxSize(inv.approxBytes), length: lengthText(inv.totalChars) }
  return inv.sizeIncomplete ? t('editorRecovery.diagnostics.summary.atLeast', params) : t('editorRecovery.diagnostics.summary.about', params)
}

export function budgetText(inv: Pick<RecoveryInventory, 'overBudget'>): string | null {
  return inv.overBudget ? t('editorRecovery.diagnostics.budget') : null
}

export function textFailureText(code: Extract<TextResult, { ok: false }>['code'], refreshed = true): string {
  switch (code) {
    case 'live':
      return t('editorRecovery.diagnostics.textFailure.live')
    case 'changed':
      return refreshed ? t('editorRecovery.diagnostics.textFailure.changedRefreshed') : t('editorRecovery.diagnostics.textFailure.changed')
    case 'missing':
      return t('editorRecovery.diagnostics.textFailure.missing')
    default:
      return t('editorRecovery.diagnostics.textFailure.failed')
  }
}

export function discardFailureText(result: Exclude<DiscardResult, 'deleted'>, refreshed = true): string {
  switch (result) {
    case 'live':
      return t('editorRecovery.diagnostics.discardFailure.live')
    case 'unknown-owner':
      return t('editorRecovery.diagnostics.discardFailure.unknownOwner')
    case 'changed':
      return refreshed ? t('editorRecovery.diagnostics.discardFailure.changedRefreshed') : t('editorRecovery.diagnostics.discardFailure.changed')
    default:
      return t('editorRecovery.diagnostics.discardFailure.failed')
  }
}

const FILE_NAME_KIND: Record<string, string> = {
  'work-research-note': 'file-notes',
  'work-private-note': 'work-reminders',
  'folder-private-note': 'folder-reminders',
  'project-record': 'research-project',
}

/** A plain file name for a downloaded copy: no path separators or odd characters from ids. */
export function downloadName(kind: string | null, entityType: string | null, entityId: string | null, at: number): string {
  const what = entityType === 'note' ? 'note' : (kind && FILE_NAME_KIND[kind]) || 'editor-draft'
  const id = (entityId || 'unknown').replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 64) || 'unknown'
  const date = new Date(at)
  const stamp = Number.isNaN(date.getTime()) ? 'undated' : date.toISOString().slice(0, 16).replace(/[-:T]/g, '')
  return `prks-recovered-${what}-${id}-${stamp}.txt`
}
