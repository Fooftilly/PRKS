import type { PicturePage } from '../../api/pictures'
import { t } from '../../i18n'
import { loadPickerCatalogs, pickRecord } from '../projects/picker'
import { picturesOfWork } from './pages'

/** One side of a comparison: a file with pictures, and the page that opens. */
export interface ComparedFile {
  readonly workId: string
  readonly title: string
  readonly pages: readonly PicturePage[]
  /** The `asset_id` of the page that opens. */
  readonly page: string
}

type Row = { id?: unknown; title?: unknown; source_kind?: unknown; author_text?: unknown }

/**
 * Asks which file stands beside `own`: another page of the same file, or another one with pictures.
 * Null when the user takes none, or when the pane that asks is `gone`: then nothing opens over the next page.
 */
export async function pickComparison(workId: string, own: ComparedFile, gone: () => boolean): Promise<ComparedFile | null> {
  const at = own.pages.findIndex(({ asset_id: id }) => id === own.page)
  const beside = own.pages[at + 1] ?? own.pages[at - 1]
  const near = beside ? { ...own, page: beside.asset_id } : null
  const { works } = await loadPickerCatalogs()
  if (gone()) return null
  const others = (Array.isArray(works) ? works as Row[] : []).filter(({ id, source_kind: kind }) => kind === 'pictures' && id !== workId)
  if (!others.length) {
    if (!near) await window.prksAlertMessage?.(t('pictures.compare.noOther'), t('pictures.compare.with'))
    return near
  }
  const items = [
    ...(near ? [{ id: workId, label: t('pictures.compare.samePages'), kind: own.title, pickType: 'work', haystack: own.title }] : []),
    ...others.map(({ id, title, author_text: author }) => ({
      id: String(id), label: String(title ?? ''), kind: String(author ?? ''), pickType: 'work', haystack: `${String(title ?? '')} ${String(author ?? '')}`,
    })),
  ]
  const picked = await pickRecord(t('pictures.compare.with'), items)
  if (!picked || gone()) return null
  if (picked.id === workId) return near
  try {
    const { record } = await window.prksRecordPreview!('work', picked.id, new AbortController().signal)
    if (gone()) return null
    const pictures = record && picturesOfWork(record)
    if (pictures) return { workId: picked.id, title: picked.label, pages: pictures.pages, page: pictures.pages[0]!.asset_id }
    await window.prksAlertMessage?.(record ? t('places.noPictures') : t('pictures.compare.notRead'), t('pictures.compare.with'))
  } catch {
    if (!gone()) await window.prksAlertMessage?.(t('pictures.compare.notRead'), t('pictures.compare.with'))
  }
  return null
}
