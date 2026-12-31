import { requestFailureText } from '../../api/failure-text'
import { prksApiRequest } from '../../api/http'
import type { PicturePage } from '../../api/pictures'
import { t } from '../../i18n'
import { loadPickerCatalogs, pickRecord } from '../projects/picker'
import { picturesOfWork } from './pages'

/** One side of a comparison: a file with pictures, and the page that opens. */
export interface ComparedFile {
  readonly title: string
  readonly pages: readonly PicturePage[]
  readonly at: number
}

type Row = { id?: unknown; title?: unknown; source_kind?: unknown; author_text?: unknown }

/** Asks which file stands beside `own`: another page of the same file, or another one with pictures. Null when the user takes none. */
export async function pickComparison(workId: string, own: ComparedFile): Promise<ComparedFile | null> {
  const near = own.pages.length > 1 ? { ...own, at: own.at + 1 < own.pages.length ? own.at + 1 : own.at - 1 } : null
  const { works } = await loadPickerCatalogs()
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
  if (!picked) return null
  if (picked.id === workId) return near
  try {
    const work = await prksApiRequest(`/api/works/${encodeURIComponent(picked.id)}`) as Record<string, unknown>
    const pictures = picturesOfWork(work)
    if (pictures) return { title: picked.label, pages: pictures.pages, at: 0 }
    await window.prksAlertMessage?.(t('places.noPictures'), t('pictures.compare.with'))
  } catch (error) {
    await window.prksAlertMessage?.(requestFailureText(error, () => t('pictures.compare.notRead'))(), t('pictures.compare.with'))
  }
  return null
}
