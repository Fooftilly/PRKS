/** How this device shows books: the letters, the line and the way through the text. One choice for all books. */
import { reactive, watch } from 'vue'
import type { BookFont } from './styles'

export type BookFlow = 'pages' | 'scroll'
export type BookPaper = 'white' | 'warm' | 'dark'

export interface BookLook {
  font: BookFont
  /** Of the letters, in pixels. */
  size: number
  /** Of a line, in letters. */
  width: number
  flow: BookFlow
  /** The numbers beside the lines of a plain text. */
  lines: boolean
}

const STORE = 'prks.bookLook'
export const SIZES = [14, 16, 18, 20, 23, 26, 30, 36] as const
export const WIDTHS = { narrow: 28, medium: 36, wide: 48 } as const
export type BookWidth = keyof typeof WIDTHS
const STANDARD: BookLook = { font: 'serif', size: 18, width: WIDTHS.medium, flow: 'scroll', lines: true }

function stored(): BookLook {
  try {
    const read = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Partial<BookLook> | null
    return {
      font: read?.font === 'sans' ? 'sans' : 'serif',
      size: (SIZES as readonly unknown[]).includes(read?.size) ? read!.size! : STANDARD.size,
      width: (Object.values(WIDTHS) as unknown[]).includes(read?.width) ? read!.width! : STANDARD.width,
      flow: read?.flow === 'pages' ? 'pages' : 'scroll',
      lines: read?.lines !== false,
    }
  } catch {
    return { ...STANDARD }
  }
}

export const bookLook = reactive(stored())
watch(bookLook, (now) => {
  try {
    localStorage.setItem(STORE, JSON.stringify(now))
  } catch { /* The choice then lasts for this page. */ }
})
