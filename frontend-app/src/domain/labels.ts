import { formatters, t, type PlainMessageKey } from '../i18n'
import type { WorkStatus } from './work-status'

const WORK_STATUS_KEYS: Record<WorkStatus, PlainMessageKey> = {
  'Not Started': 'common.workStatus.notStarted',
  Planned: 'common.workStatus.planned',
  'In Progress': 'common.workStatus.inProgress',
  Completed: 'common.workStatus.completed',
  Paused: 'common.workStatus.paused',
}

/** The display label of a stored Work status. The stored value never changes with the language. */
export function workStatusLabel(status: WorkStatus): string {
  return t(WORK_STATUS_KEYS[status])
}

const FILE_SIZE_KEYS = {
  B: 'common.fileSize.bytes',
  KB: 'common.fileSize.kilobytes',
  MB: 'common.fileSize.megabytes',
  GB: 'common.fileSize.gigabytes',
  TB: 'common.fileSize.terabytes',
  PB: 'common.fileSize.petabytes',
} as const

export type FileSizeUnit = keyof typeof FILE_SIZE_KEYS
export const FILE_SIZE_UNITS = Object.keys(FILE_SIZE_KEYS) as FileSizeUnit[]

/** `value` already in `unit`; PRKS counts KB, MB and so on in steps of 1024. */
export function fileSizeText(value: number, unit: FileSizeUnit, options?: Intl.NumberFormatOptions): string {
  return t(FILE_SIZE_KEYS[unit], { size: formatters().number(value, options) })
}

const ROLE_KEYS: Record<string, PlainMessageKey> = {
  Author: 'common.role.author',
  Editor: 'common.role.editor',
  Reviewer: 'common.role.reviewer',
  Mentioned: 'common.role.mentioned',
  Translator: 'common.role.translator',
  Introduction: 'common.role.introduction',
  Foreword: 'common.role.foreword',
  Afterword: 'common.role.afterword',
  Interviewee: 'common.role.interviewee',
  Interviewer: 'common.role.interviewer',
  Recipient: 'common.role.recipient',
  Linked: 'common.role.linked',
}

/** The display label of a stored role type. An unknown stored value shows as stored. */
export function roleLabel(role: string): string {
  const key = Object.hasOwn(ROLE_KEYS, role) ? ROLE_KEYS[role] : undefined
  return key ? t(key) : role
}
