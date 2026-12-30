import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCamera, readIsbn } from './reader'

const video = () => Object.defineProperty(document.createElement('video'), 'readyState', { value: 4 })

function detectorOf(detect: () => Promise<unknown>, formats = ['ean_13']) {
  return class {
    static getSupportedFormats = async () => formats
    detect = detect
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('reading an ISBN from the camera', () => {
  it('waits for a barcode that is an ISBN', async () => {
    const seen = [[], [{ rawValue: '4006381333931' }], [{ rawValue: '9780195117898' }], [{ rawValue: '9780195117899' }]]
    vi.stubGlobal('BarcodeDetector', detectorOf(async () => seen.shift() ?? []))
    await expect(readIsbn(video(), new AbortController().signal)).resolves.toBe('9780195117899')
    expect(seen).toEqual([])
  })

  it('takes its own reader, with its own WebAssembly file, where the browser reads no EAN-13', async () => {
    const prepare = vi.fn()
    vi.stubGlobal('BarcodeDetector', detectorOf(async () => [], ['qr_code']))
    vi.stubGlobal('BarcodeDetectionAPI', {
      BarcodeDetector: detectorOf(async () => [{ rawValue: '9780195117899' }]), prepareZXingModule: prepare,
    })
    const reading = readIsbn(video(), new AbortController().signal)
    await vi.waitFor(() => expect(document.head.querySelector('script[src="/vendor/barcode-detector/barcode-detector.js"]')).not.toBeNull())
    document.head.querySelector('script[src="/vendor/barcode-detector/barcode-detector.js"]')!.dispatchEvent(new Event('load'))
    await expect(reading).resolves.toBe('9780195117899')
    const { locateFile } = prepare.mock.calls[0][0].overrides
    expect(locateFile('zxing_reader.wasm', 'https://cdn.example/')).toBe('/vendor/barcode-detector/zxing_reader.wasm')
  })

  it('stops with its signal, and says when no picture can be read', async () => {
    vi.stubGlobal('BarcodeDetector', detectorOf(async () => []))
    const ended = new AbortController()
    const reading = readIsbn(video(), ended.signal)
    ended.abort()
    await expect(reading).resolves.toBeNull()
    vi.stubGlobal('BarcodeDetector', detectorOf(async () => { throw new Error('no') }))
    await expect(readIsbn(video(), new AbortController().signal)).rejects.toMatchObject({ problem: 'reader' })
  })
})

describe('opening the camera', () => {
  it.each([
    ['NotAllowedError', 'denied'],
    ['NotFoundError', 'none'],
  ])('reports %s as %s', async (name, problem) => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => { throw new DOMException('no', name) } } })
    await expect(openCamera()).rejects.toMatchObject({ problem })
  })

  it('says that an address without https has no camera', async () => {
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('isSecureContext', false)
    await expect(openCamera()).rejects.toMatchObject({ problem: 'insecure' })
  })
})
