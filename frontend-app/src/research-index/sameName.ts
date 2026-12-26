import { openWhenFree } from '../features/concepts/intents'
import { t } from '../i18n'

export interface NamedRecord {
  id?: string
  name?: string
}

export type SameNameChoice = { create: true } | { open: string } | null

/**
 * Asks before a second record gets a name one already has (compared as a
 * Concept name: case, spacing and Unicode form do not count). A list that
 * cannot be read stops nothing. `null`: the user cancelled, or the asking
 * page is gone.
 */
export async function chooseForSameName(
  name: string,
  read: (() => Promise<NamedRecord[]>) | undefined,
  copy: { title: string; message: (existing: string) => string },
  current: () => boolean,
): Promise<SameNameChoice> {
  const keyOf = window.prksNormalizeConceptKey
  const confirmFn = window.prksConfirmDialog
  if (!read || typeof keyOf !== 'function' || typeof confirmFn !== 'function') return { create: true }
  const wanted = keyOf(name)
  const rows = await read().catch(() => [])
  if (!current()) return null
  const match = rows.find(row => row.id && row.name && keyOf(row.name) === wanted)
  if (!match?.id) return { create: true }
  let another = false
  const open = await openWhenFree(current, () => confirmFn({
    title: copy.title,
    message: copy.message(match.name ?? ''),
    confirmLabel: t('components.sameName.open'),
    alternativeLabel: t('components.sameName.another'),
    onAlternative: () => { another = true },
    danger: false,
  }))
  if (!current()) return null
  if (open) return { open: match.id }
  return another ? { create: true } : null
}
