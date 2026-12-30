import { noteFinalPrksTransportFailure, readPictureFile } from '../../api/http'
import type { Picture } from './model'

const KEPT: Readonly<Record<string, Picture['type']>> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif' }
/** Over this, a browser on a phone can run out of memory while it writes the file. */
const MOST_BYTES = 50 * 1024 * 1024

async function asPng(bitmap: ImageBitmap): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  return new Promise((done) => canvas.toBlob(done, 'image/png'))
}

async function readPicture(src: string, signal: AbortSignal): Promise<Picture | null> {
  let blob = await readPictureFile(src, signal)
  if (!blob) return null
  const bitmap = await createImageBitmap(blob)
  try {
    const kept = KEPT[blob.type.split(';')[0]!]
    if (!kept) blob = await asPng(bitmap) ?? blob
    if (!kept && blob.type !== 'image/png') return null
    return { bytes: new Uint8Array(await blob.arrayBuffer()), type: kept ?? 'png', width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

/** The pictures that PRKS can read. `lost` counts the others. */
export async function readPictures(sources: readonly string[], signal: AbortSignal): Promise<{ pictures: Map<string, Picture>, lost: number }> {
  const pictures = new Map<string, Picture>()
  let bytes = 0
  for (const src of sources) {
    const picture = await readPicture(src, signal).catch((error: unknown) => {
      if (signal.aborted) throw error
      noteFinalPrksTransportFailure(error)
      return null
    })
    if (!picture || bytes + picture.bytes.length > MOST_BYTES) continue
    bytes += picture.bytes.length
    pictures.set(src, picture)
  }
  return { pictures, lost: sources.length - pictures.size }
}
