/**
 * Work progress status vocabulary. Mirrors the DB check and backend
 * metadata_rules.WORK_STATUSES; pinned by tests/test_contract_parity.py.
 *
 * Domain owner: the route parser imports it to validate `#/progress`, and
 * Work and Progress code import it directly, not through routing.
 */
export const WORK_STATUSES = ['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused'] as const

export type WorkStatus = (typeof WORK_STATUSES)[number]

export function isWorkStatus(value: string): value is WorkStatus {
  return (WORK_STATUSES as readonly string[]).indexOf(value) >= 0
}

/**
 * Progress navigation lists the domain statuses with the last two swapped.
 * `WORK_STATUSES` ends Completed, Paused; navigation lists Paused, then Completed.
 */
export function progressNavigationOrder(): readonly WorkStatus[] {
  const earlier = WORK_STATUSES.slice(0, -2)
  const beforeLast = WORK_STATUSES[WORK_STATUSES.length - 2]
  const last = WORK_STATUSES[WORK_STATUSES.length - 1]
  return [...earlier, last, beforeLast]
}
