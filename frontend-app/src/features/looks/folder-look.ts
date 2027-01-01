import { t } from '../../i18n'
import { lookChanges, lookOf, type Look } from './looks'
import { openLook } from './look-request'

/** How many subfolders are saved at one time. */
const AT_ONCE = 4

const reasonOf = (error: unknown): string => (error instanceof Error && error.message) || t('looks.saveFailed')

/**
 * Gives the folders the look. `shown` is the look each one had when the window
 * opened; it leaves out a folder that somebody changed since, which keeps its own.
 */
async function lookAll(shown: Map<string, Look>, look: Look): Promise<string | null> {
  const waiting = [...shown]
  let failed = 0
  let kept = 0
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [id, had] = next
      try {
        await window.patchFolder?.(id, { ...look }, { shown: had })
        shown.set(id, look)
        window.prksPins?.changed({ type: 'folder', id, ...look })
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'changed_elsewhere') {
          shown.delete(id)
          kept += 1
        } else failed += 1
      }
    }
  }))
  return [failed && t('looks.someFailed', { count: failed }), kept && t('looks.someKept', { count: kept })]
    .filter(Boolean).join(' ') || null
}

/** `shows` tells if the page of the folder is still there: the list can come after the user went on. */
export async function openFolderLook(folder: { id: string; title: string; source: object }, shows: () => boolean): Promise<void> {
  const rows = (await window.fetchFolders?.()) ?? []
  if (!shows()) return
  const byId = new Map(rows.map((row) => [String(row.id), row]))
  const subfolders = new Map([...window.prksCollectFolderDescendantIds?.(folder.id, rows) ?? []]
    .map((id) => [id, lookOf(byId.get(id) ?? {})]))
  let shown = lookOf(folder.source)
  openLook({
    name: folder.title,
    icon: 'folder',
    look: shown,
    subfolders: subfolders.size,
    async save(look, withSubfolders) {
      try {
        await window.patchFolder?.(folder.id, lookChanges(shown, look), { shown })
      } catch (error) {
        const { code, field, current } = (error ?? {}) as { code?: string; field?: string; current?: unknown }
        // The next Save replaces the value that this message names.
        if (code === 'changed_elsewhere' && (field === 'color' || field === 'symbol')) {
          shown = lookOf({ ...shown, [field]: current })
        }
        return { reason: reasonOf(error), look: shown }
      }
      shown = look
      const reason = withSubfolders ? await lookAll(subfolders, look) : null
      await window.prksShowFolderEdit?.(folder.id)
      return { reason, look: shown }
    },
  })
}
