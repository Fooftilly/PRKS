import { t } from '../../i18n'
import type { ProjectOperation } from './records'

export interface RefusedProjectChange {
  op: ProjectOperation
  /** The change in the researcher's words. */
  what: string
  /** Why PRKS did not save it. */
  why: string
  /** The text the change carries, for reading and copying. */
  fields: { label: string; value: string }[]
  /** Whether the change can be sent again on the current revision. */
  reappliable: boolean
}

const TEXT_LABELS: Readonly<Record<string, () => string>> = {
  title: () => t('projects.detail.title'),
  purpose: () => t('projects.detail.purpose'),
  description: () => t('projects.detail.description'),
  scope: () => t('projects.detail.scope'),
  statement: () => t('projects.question.statement'),
  notes: () => t('projects.question.notes'),
  resolution: () => t('projects.question.resolution'),
  locator: () => t('projects.link.locator'),
  note: () => t('projects.link.note'),
}

/** The refused changes of one Project, in queue order. */
export function refusedProjectChanges(operations: readonly ProjectOperation[], projectId: string): ProjectOperation[] {
  const projectOf = window.prksProjectIdOfOperation
  if (typeof projectOf !== 'function') return []
  return operations.filter((op) => op.status === 'conflict' && projectOf(op) === projectId)
}

function typedText(op: ProjectOperation): { label: string; value: string }[] {
  const payload = op.payload ?? {}
  const nested = payload.fields
  const source = (nested && typeof nested === 'object' ? nested : payload) as Record<string, unknown>
  const out: { label: string; value: string }[] = []
  for (const [name, label] of Object.entries(TEXT_LABELS)) {
    const value = source[name]
    if (typeof value === 'string' && value !== '') out.push({ label: label(), value })
  }
  return out
}

export function refusedChange(op: ProjectOperation): RefusedProjectChange {
  const described = window.prksRefusedChange?.(op)
  return {
    op,
    what: described?.what || op.operation,
    why: described?.why || '',
    fields: /^(CREATE|SET)_/.test(op.operation) ? typedText(op) : [],
    reappliable: /^SET_/.test(op.operation) && op.server_result?.code === 'REVISION_CONFLICT',
  }
}
