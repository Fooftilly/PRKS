import { prksApiRequest } from '../../api/http'
import { newRequestId } from '../../api/request-id'

/** The largest canvas that every supported browser can draw. */
const MAX_PIXELS = 16_777_216
const MAX_SIDE = 12_000
const MAX_BYTES = 8 * 1024 * 1024
const SENT_AS_IS = ['image/jpeg', 'image/png', 'image/webp']

export interface Size { width: number; height: number }

export interface SavedPicture {
  url: string
  /** Both sizes, when the picture was made smaller. */
  smaller: { from: Size; to: Size } | null
}

/** The browser or the server cannot read the picture. `format` names a format that browsers may not know. */
export class PictureUnreadable extends Error {
  readonly format: string | null

  constructor(format: string | null) {
    super('unreadable picture')
    this.format = format
  }
}

/** Limits the area, not only the long side, so the text of a long screenshot stays readable. */
export function fittedSize({ width, height }: Size): Size {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)))
  return scaled({ width, height }, scale)
}

function scaled({ width, height }: Size, scale: number): Size {
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

function unknownFormat(file: File): string | null {
  const kind = /^image\/(?:x-)?([\w.-]+)/.exec(file.type)?.[1] ?? /\.(\w+)$/.exec(file.name)?.[1] ?? ''
  return !kind || /^(?:jpe?g|png|webp|gif|bmp)$/i.test(kind) ? null : kind.toUpperCase()
}

type Encode = (type: string, quality: number) => Promise<Blob | null>

function draw(bitmap: ImageBitmap, { width, height }: Size, paper: boolean): Encode {
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height })
  const pen = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null
  if (!pen) return () => Promise.resolve(null)
  if (paper) {
    pen.fillStyle = 'white'
    pen.fillRect(0, 0, width, height)
  }
  pen.imageSmoothingQuality = 'high'
  pen.drawImage(bitmap, 0, 0, width, height)
  return 'convertToBlob' in canvas
    ? (type, quality) => canvas.convertToBlob({ type, quality })
    : (type, quality) => new Promise((done) => { canvas.toBlob(done, type, quality) })
}

/** The best picture that fits the size limit of the server: first less quality, then fewer pixels. */
async function encoded(bitmap: ImageBitmap, wanted: Size): Promise<{ blob: Blob; size: Size } | null> {
  for (let scale = 1; scale > 0.1; scale *= 0.8) {
    const size = scaled(wanted, scale)
    const encode = draw(bitmap, size, false)
    // A browser that cannot write WebP answers with PNG.
    const first = await encode('image/webp', 0.92)
    if (!first) return null
    if (first.size <= MAX_BYTES) return { blob: first, size }
    const webp = first.type === 'image/webp'
    // JPEG has no transparency, so it gets white paper.
    const again = webp ? encode : draw(bitmap, size, true)
    for (const quality of webp ? [0.8, 0.65] : [0.92, 0.8, 0.65]) {
      const blob = await again(webp ? 'image/webp' : 'image/jpeg', quality)
      if (blob && blob.size <= MAX_BYTES) return { blob, size }
    }
  }
  return null
}

async function send(id: string, blob: Blob): Promise<string> {
  const answer = await prksApiRequest(`/api/note-images/${id}`, { method: 'PUT', body: blob }) as { url?: unknown } | null
  if (typeof answer?.url !== 'string') throw new TypeError('note image answer')
  return answer.url
}

const refused = (error: unknown) => (error as { code?: unknown } | null)?.code === 'NOTE_IMAGE_UNREADABLE'

/** Saves a picture in the Library, made smaller only where it must be. */
export async function savePicture(file: File): Promise<SavedPicture> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new PictureUnreadable(unknownFormat(file))
  }
  try {
    const id = newRequestId().replaceAll('-', '')
    const from = { width: bitmap.width, height: bitmap.height }
    const wanted = fittedSize(from)
    if (wanted.width === from.width && wanted.height === from.height && file.size <= MAX_BYTES && SENT_AS_IS.includes(file.type)) {
      try {
        return { url: await send(id, file), smaller: null }
      } catch (error) {
        // The browser shows some pictures that the server refuses, such as a moving one: send what it shows.
        if (!refused(error)) throw error
      }
    }
    const made = await encoded(bitmap, wanted)
    if (!made) throw new PictureUnreadable(null)
    try {
      const url = await send(id, made.blob)
      return { url, smaller: made.size.width < from.width ? { from, to: made.size } : null }
    } catch (error) {
      throw refused(error) ? new PictureUnreadable(null) : error
    }
  } finally {
    bitmap.close()
  }
}
