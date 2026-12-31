import type { RelSummaryPart } from '../../components/relSummary'
import type { WorkBook } from '../book/book'
import type { WorkPictures } from '../pictures/pages'
import type { WorkSound } from '../sound/recordings'
import type { WorkVideoSource } from './video-embed'

/**
 * Work tile shell model. The route session paints `WorkMainSurface`.
 * A video kind carries the effective source; `WorkVideoPane` resolves the
 * player. The PDF host is filled by initPdfViewerForWork. Research Notes
 * mount into the anchor afterwards.
 */

export type WorkMainSurfaceKind = 'pdf' | 'video' | 'video_file' | 'audio' | 'pictures' | 'ebook' | 'text' | 'empty'

export interface WorkMainSurfaceModel {
  workId: string
  generation?: number | null
  kind: WorkMainSurfaceKind
  hasFile: boolean
  showHeader: boolean
  title: string
  docType: string
  relSummaryParts: RelSummaryPart[]
  video: WorkVideoSource | null
  sound: WorkSound | null
  pictures: WorkPictures | null
  book: WorkBook | null
  /** The day or the year of the file. */
  dated: string
  /** "May I quote this?", as the user wrote it. */
  permission: string
  paper: string
  /** The address of a file without a PDF. */
  webPage: string
}
