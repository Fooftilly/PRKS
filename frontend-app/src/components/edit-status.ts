import type { LiveText } from '../i18n'

/**
 * A recoverable editor refusal. `conflict`: another edit or delete got there
 * first. `error`: anything else the user can retry or correct.
 */
export interface EditStatus {
  kind: 'conflict' | 'error'
  /** A server message stays a string; local copy is a LiveText so it follows the language. */
  message: string | LiveText
}

export function editStatusText(status: EditStatus | null): string {
  if (!status) return ''
  return typeof status.message === 'function' ? status.message() : status.message
}
