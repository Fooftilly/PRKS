import { isbn13 } from '../../domain/identifiers'

/** What reads barcodes: the browser itself, or the vendored reader where it cannot. */
interface Detector {
  detect(source: HTMLVideoElement): Promise<ReadonlyArray<{ rawValue: string }>>
}
export interface DetectorClass {
  new (options: { formats: string[] }): Detector
  getSupportedFormats(): Promise<string[]>
}
export interface VendoredReader {
  BarcodeDetector: DetectorClass
  prepareZXingModule(options: { overrides: { locateFile: (path: string, prefix: string) => string } }): void
}

const FOLDER = '/vendor/barcode-detector/'
const FORMATS = { formats: ['ean_13'] }

let vendored: Promise<VendoredReader> | null = null

function loadVendored(): Promise<VendoredReader> {
  vendored ??= new Promise<VendoredReader>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `${FOLDER}barcode-detector.js`
    script.onload = () => {
      const reader = window.BarcodeDetectionAPI
      if (!reader) return reject(new Error('The barcode reader did not load.'))
      // Without this the package asks a CDN for its WebAssembly file.
      reader.prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? `${FOLDER}zxing_reader.wasm` : prefix + path) },
      })
      resolve(reader)
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('The barcode reader could not be loaded.'))
    }
    document.head.appendChild(script)
  }).catch((error: unknown) => {
    vendored = null
    throw error
  })
  return vendored
}

async function detector(): Promise<Detector> {
  const native = window.BarcodeDetector
  if (native) {
    const formats = await native.getSupportedFormats().catch(() => [] as string[])
    if (formats.includes('ean_13')) return new native(FORMATS)
  }
  return new (await loadVendored()).BarcodeDetector(FORMATS)
}

/** Why there is no scan. */
export type ScanProblem = 'denied' | 'none' | 'insecure' | 'reader'

export class ScanError extends Error {
  constructor(readonly problem: ScanProblem) {
    super(problem)
  }
}

export async function openCamera(): Promise<MediaStream> {
  // A browser gives a page the camera only over https or on localhost.
  const media = navigator.mediaDevices as MediaDevices | undefined
  if (!media?.getUserMedia) throw new ScanError(window.isSecureContext ? 'none' : 'insecure')
  try {
    return await media.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } } })
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    throw new ScanError(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'none')
  }
}

const PAUSE_MS = 150

/** The first ISBN that `video` shows; pictures stay in this page. Null when `signal` ends the scan. */
export async function readIsbn(video: HTMLVideoElement, signal: AbortSignal): Promise<string | null> {
  const reader = await detector().catch(() => {
    throw new ScanError('reader')
  })
  let failures = 0
  while (!signal.aborted) {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      try {
        for (const { rawValue } of await reader.detect(video)) {
          const isbn = isbn13(rawValue)
          if (isbn && !signal.aborted) return isbn
        }
        failures = 0
      } catch {
        // One picture may fail while the camera turns; a reader that never works says so.
        if (++failures === 5) throw new ScanError('reader')
      }
    }
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
  }
  return null
}
