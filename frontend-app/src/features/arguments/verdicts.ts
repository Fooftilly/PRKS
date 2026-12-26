import { t } from '../../i18n'

const LABELS = {
  supports: 'arguments.verdict.supports',
  opposes: 'arguments.verdict.opposes',
  qualifies: 'arguments.verdict.qualifies',
  holds: 'arguments.verdict.holds',
} as const

/** The server's label, or the built-in one for a row an unsent change put here, which carries only the id. */
export function verdictLabelFor(id: string, serverLabel: string): string {
  return serverLabel || (Object.hasOwn(LABELS, id) ? t(LABELS[id as keyof typeof LABELS]) : id)
}
