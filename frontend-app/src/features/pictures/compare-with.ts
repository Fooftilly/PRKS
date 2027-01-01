import type { PicturePage } from '../../api/pictures'
import { t } from '../../i18n'
import { loadPickerFiles, pickRecord } from '../projects/picker'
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
export async function pickComparison(workId: string, own: () => ComparedFile, gone: () => boolean): Promise<ComparedFile | null> {
  /** The page beside the open one. Another member can change the pages while the user chooses. */
  const near = () => {
    const now = own()
    const at = now.pages.findIndex(({ asset_id: id }) => id === now.page)
    const beside = now.pages[at + 1] ?? now.pages[at - 1]
    return beside ? { ...now, page: beside.asset_id } : null
  }
  const works = await loadPickerFiles() as readonly Row[] | null
  if (gone()) return null
  if (!works) await window.prksAlertMessage?.(t('pictures.compare.noList'), t('pictures.compare.with'))
  const others = (works ?? []).filter(({ id, source_kind: kind }) => kind === 'pictures' && id !== workId)
  if (!others.length) {
    if (works && !near()) await window.prksAlertMessage?.(t('pictures.compare.noOther'), t('pictures.compare.with'))
    return gone() ? null : near()
  }
  const { title: file } = own()
  const items = [
    ...(near() ? [{ id: workId, label: t('pictures.compare.samePages'), kind: file, pickType: 'work', haystack: file }] : []),
    ...others.map(({ id, title, author_text: author }) => ({
      id: String(id), label: String(title ?? ''), kind: String(author ?? ''), pickType: 'work', haystack: `${String(title ?? '')} ${String(author ?? '')}`,
    })),
  ]
  const picked = await pickRecord(t('pictures.compare.with'), items)
  if (!picked || gone()) return null
  if (picked.id === workId) return near()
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
