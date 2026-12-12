import { formatters, t } from '../i18n'

export type ScopeLineOptions = {
  shown?: number | null
  total?: number | null
  filter?: string | boolean | null
  label?: string | null
  unavailable?: boolean
  unavailableText?: string
}

/** Collection scope wording ("12 of 48 matching", "128 People"). */
export function scopeLineParts(options: ScopeLineOptions): string[] {
  const parts: string[] = []
  const label = options.label != null ? String(options.label).trim() : ''
  const totalKnown = options.total != null && Number.isFinite(Number(options.total))
  const shownKnown = options.shown != null && Number.isFinite(Number(options.shown))
  // A caller with its own whitespace rules can supply the active state directly.
  const filterOn = typeof options.filter === 'boolean' ? options.filter : !!options.filter?.trim()

  if (shownKnown && totalKnown && filterOn) {
    parts.push(t('components.scopeLine.matching', { shown: Number(options.shown), total: Number(options.total) }))
  } else if (totalKnown) {
    const total = Number(options.total)
    parts.push(label ? t('components.scopeLine.total', { count: total, label }) : formatters().number(total))
  } else if (shownKnown && filterOn) {
    parts.push(t('components.scopeLine.matchingOnly', { count: Number(options.shown) }))
  } else if (options.unavailable) {
    parts.push(options.unavailableText || t('components.scopeLine.unavailable'))
  }

  return parts
}
