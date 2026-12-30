import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fittedSize, PictureUnreadable, savePicture } from './pasted-picture'

const sent: Blob[] = []
let refuseFirst = false
/** Bytes of one pixel at full quality, for each format that this browser writes. */
let weight: Record<string, number> = {}

function file(size = 1000, type = 'image/png', name = 'image.png'): File {
  const made = new File(['x'], name, { type })
  Object.defineProperty(made, 'size', { value: size })
  return made
}

beforeEach(() => {
  sent.length = 0
  refuseFirst = false
  weight = { 'image/webp': 0.1, 'image/jpeg': 0.2, 'image/png': 1 }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: Blob }) => {
    sent.push(init.body)
    if (refuseFirst && sent.length === 1) return Response.json({ error: 'x', code: 'NOTE_IMAGE_UNREADABLE' }, { status: 422 })
    return Response.json({ url: `https://pasted.prks.invalid/${url.split('/').at(-1)}` })
  }))
  vi.stubGlobal('OffscreenCanvas', class {
    width: number
    height: number
    constructor(width: number, height: number) { this.width = width; this.height = height }
    getContext() { return { drawImage: vi.fn(), fillRect: vi.fn() } }
    convertToBlob({ type, quality }: { type: string; quality: number }) {
      const kind = weight[type] === undefined ? 'image/png' : type
      const blob = new Blob(['x'], { type: kind })
      Object.defineProperty(blob, 'size', { value: this.width * this.height * weight[kind]! * (kind === 'image/png' ? 1 : quality) })
      return Promise.resolve(blob)
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

const shows = (width: number, height: number) =>
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width, height, close: vi.fn() })))

it('limits the area and the longest side', () => {
  expect(fittedSize({ width: 3840, height: 2160 })).toEqual({ width: 3840, height: 2160 })
  expect(fittedSize({ width: 4096, height: 4096 })).toEqual({ width: 4096, height: 4096 })
  expect(fittedSize({ width: 8000, height: 6000 })).toEqual({ width: 4729, height: 3547 })
  expect(fittedSize({ width: 2000, height: 12_000 })).toEqual({ width: 1672, height: 10_033 })
  expect(fittedSize({ width: 300, height: 30_000 })).toEqual({ width: 120, height: 12_000 })
})

it('sends a picture inside the limits as it is', async () => {
  shows(100, 50)
  const picture = file()
  const saved = await savePicture(picture)
  expect(saved.url).toMatch(/^https:\/\/pasted\.prks\.invalid\/[0-9a-f]{32}$/)
  expect(saved.smaller).toBeNull()
  expect(sent).toEqual([picture])
})

it('makes a large picture smaller and says so', async () => {
  shows(8000, 6000)
  expect((await savePicture(file())).smaller).toEqual({ from: { width: 8000, height: 6000 }, to: { width: 4729, height: 3547 } })
  expect(sent[0]!.type).toBe('image/webp')
})

it('lowers the quality first, then the size', async () => {
  shows(4000, 4000)
  weight['image/webp'] = 0.7
  expect((await savePicture(file(9_000_000))).smaller).toBeNull()
  weight['image/webp'] = 1.1
  expect((await savePicture(file(9_000_000))).smaller!.to).toEqual({ width: 3200, height: 3200 })
  for (const blob of sent) expect(blob.size).toBeLessThanOrEqual(8 * 1024 * 1024)
})

it('writes JPEG or PNG where the browser cannot write WebP', async () => {
  delete weight['image/webp']
  shows(4000, 4000)
  await savePicture(file(9_000_000))
  shows(1000, 1000)
  await savePicture(file(1000, 'image/bmp'))
  expect(sent.map((blob) => blob.type)).toEqual(['image/jpeg', 'image/png'])
})

it('sends what the browser shows when the server refuses the original', async () => {
  shows(100, 50)
  refuseFirst = true
  expect((await savePicture(file())).smaller).toBeNull()
  expect(sent.map((blob) => blob.type)).toEqual(['image/png', 'image/webp'])
})

it('names a format that the browser cannot read', async () => {
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new DOMException('no') }))
  const format = (picture: File) => savePicture(picture).catch((error: unknown) => (error as PictureUnreadable).format)
  expect(await format(file(1, 'image/heic', 'a.heic'))).toBe('HEIC')
  expect(await format(file(1, '', 'a.HEIC'))).toBe('HEIC')
  expect(await format(file(1, 'image/png'))).toBeNull()
  expect(sent).toEqual([])
})
