import { t } from '../../i18n'
import { lookOf, type Look } from './looks'
import { openLook } from './look-request'

/** How many subfolders are saved at one time. */
const AT_ONCE = 4

const reasonOf = (error: unknown): string => (error instanceof Error && error.message) || t('looks.saveFailed')

function changes(from: Look, to: Look): Partial<Look> {
  return {
    ...(from.color === to.color ? {} : { color: to.color }),
    ...(from.symbol === to.symbol ? {} : { symbol: to.symbol }),
  }
}

/** Gives the folders the look, and answers how many could not get it. */
async function lookAll(folderIds: readonly string[], look: Look): Promise<number> {
  const waiting = [...folderIds]
  let failed = 0
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let id = waiting.shift(); id; id = waiting.shift()) {
      try {
        await window.patchFolder?.(id, { ...look }, { shown: {} })
      } catch {
        failed += 1
      }
    }
  }))
  return failed
}

export async function openFolderLook(folder: { id: string; title: string; source: object }): Promise<void> {
  const rows = (await window.fetchFolders?.()) ?? []
  const subfolders = [...window.prksCollectFolderDescendantIds?.(folder.id, rows) ?? []]
  let shown = lookOf(folder.source)
  openLook({
    name: folder.title,
    icon: 'folder',
    look: shown,
    subfolders: subfolders.length,
    async save(look, withSubfolders) {
      try {
        await window.patchFolder?.(folder.id, changes(shown, look), { shown })
      } catch (error) {
        const { code, field, current } = (error ?? {}) as { code?: string; field?: string; current?: unknown }
        // The next Save replaces the value that this message names.
        if (code === 'changed_elsewhere' && (field === 'color' || field === 'symbol')) {
          shown = lookOf({ ...shown, [field]: current })
        }
        return { reason: reasonOf(error), look: shown }
      }
      shown = look
      const failed = withSubfolders ? await lookAll(subfolders, look) : 0
      await window.prksShowFolderEdit?.(folder.id)
      return { reason: failed ? t('looks.someFailed', { count: failed }) : null, look: shown }
    },
  })
}
