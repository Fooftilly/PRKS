/**
 * A recoverable editor refusal. `conflict`: another edit or delete got there
 * first. `error`: anything else the user can retry or correct.
 */
export interface EditStatus {
  kind: 'conflict' | 'error'
  message: string
}
