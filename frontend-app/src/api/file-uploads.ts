/**
 * Uploads in parts (`/api/file-uploads`, #2364): a large file goes up part by
 * part, so a lost connection costs one part. The name of an upload comes from
 * the file, so the same file, chosen again later, goes on where it stopped.
 */
import { formatByteSize } from '../features/create-forms/new-file/byte-size'
import { isPictureType } from '../features/pictures/formats'
import { isSoundType } from '../features/sound/formats'
import { isVideoType } from '../features/video-file/formats'
import { t } from '../i18n'
import { PrksApiError, prksApiRequest } from './http'
import type { components } from './generated/openapi'

type Schemas = components['schemas']
export type StorageSpace = Schemas['StorageSpace']

/** The type of a file that PRKS only keeps, beside the main file of a source. */
export const OTHER_FILE = 'application/octet-stream'

/** A file larger than this goes up in parts. */
export const LARGE_FILE_BYTES = 16 * 1024 * 1024

export interface PartsWatch {
  /** The server was asked: how much room it has for new files, and how many bytes of this one are still to come. */
  room: (space: StorageSpace, missing: number) => void
  sent: (bytes: number) => void
  /** The connection is lost, and the upload waits for it. */
  waiting: (waits: boolean) => void
  /** The server makes the item now, or has made it without an answer: it is too late to stop. */
  finishing: (late: boolean) => void
}

function invalid(): PrksApiError {
  return new PrksApiError(t('common.unreadableAnswer'), 200, 'invalid_response')
}

function numbers<K extends string>(value: unknown, ...keys: K[]): Record<K, number> {
  const record = (value ?? {}) as Record<string, unknown>
  if (keys.some((key) => !Number.isSafeInteger(record[key]) || (record[key] as number) < 0)) throw invalid()
  return record as Record<K, number>
}

export async function storageSpace(signal?: AbortSignal): Promise<StorageSpace> {
  const answer = await prksApiRequest('/api/storage-space', { signal }) as Record<string, unknown> | null
  return {
    ...numbers(answer, 'free_bytes', 'total_bytes', 'part_bytes'),
    limits: numbers(answer?.limits, 'pdf', 'sound', 'video', 'picture', 'file'),
  }
}

function refuse(message: string, status: number, code: string): never {
  throw new PrksApiError(message, status, code, { message, item: null })
}

/** Refuses a file that is larger than the server takes. */
function checkSize({ size, type }: File, space: StorageSpace): void {
  const kind = isSoundType(type) ? 'sound' : isVideoType(type) ? 'video' : isPictureType(type) ? 'picture' : type === OTHER_FILE ? 'file' : 'pdf'
  const limit = space.limits[kind]
  if (size > limit) refuse(t('addSource.large.tooLarge', { size: formatByteSize(size), limit: formatByteSize(limit) }), 413, 'PROCESSING_UPLOAD_TOO_LARGE')
}

/** Refuses a file whose bytes that are still to come do not fit. */
function checkRoom(size: number, space: StorageSpace): void {
  if (size > space.free_bytes) refuse(t('addSource.large.noRoom', { size: formatByteSize(size), free: formatByteSize(space.free_bytes) }), 507, 'STORAGE_FULL')
}

/** What tells one file from another: its name, size and date, and its first and last bytes. Not a secret. */
export async function uploadName(file: File): Promise<string> {
  const edge = 64 * 1024
  const ends = await new Blob([file.slice(0, edge), file.slice(Math.max(edge, file.size - edge))]).arrayBuffer()
  const bytes = [...new TextEncoder().encode(`${file.name}\0${file.type}\0${file.lastModified}\0`), ...new Uint8Array(ends)]
  let one = 0xdeadbeef
  let two = 0x41c6ce57
  for (const byte of bytes) {
    one = Math.imul(one ^ byte, 2654435761)
    two = Math.imul(two ^ byte, 1597334677)
  }
  one = Math.imul(one ^ (one >>> 16), 2246822507) ^ Math.imul(two ^ (two >>> 13), 3266489909)
  two = Math.imul(two ^ (two >>> 16), 2246822507) ^ Math.imul(one ^ (one >>> 13), 3266489909)
  return `${file.size}-${(two >>> 0).toString(16).padStart(8, '0')}${(one >>> 0).toString(16).padStart(8, '0')}`
}

const CRC = Uint32Array.from({ length: 256 }, (_, start) => {
  let value = start
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
  return value
})
/** The CRC-32 of the first `size` bytes. Two files can have the same upload name, so the bytes that the server has may be of another one. */
async function crc32(file: File, size: number, signal: AbortSignal): Promise<number> {
  const step = 4 * 1024 * 1024
  let value = 0xffffffff
  for (let from = 0; from < size; from += step) {
    signal.throwIfAborted()
    for (const byte of new Uint8Array(await file.slice(from, Math.min(size, from + step)).arrayBuffer())) value = CRC[(value ^ byte) & 0xff]! ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

/** Whether to ask again later: the connection or the server went away, or another request holds the upload. */
function passes(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (!(error instanceof PrksApiError)) return false
  return error.code === 'UPLOAD_NOT_THERE' || [408, 429, 502, 504].includes(error.status)
    || (error.status === 503 && !/^(MALWARE|PROCESSING_PICTURE)/.test(error.code ?? ''))
}

const WAITS_MS = [1000, 2000, 5000, 10_000, 20_000]
/** How long an upload waits for the server without any progress. */
const PATIENCE_MS = 15 * 60_000

/** Waits between two attempts, longer each time, until something arrives. A connection that is back ends the wait. */
function patience() {
  let attempts = 0
  let waited = 0
  return {
    moved(): void {
      attempts = waited = 0
    },
    async wait(error: unknown, signal: AbortSignal): Promise<void> {
      if (waited >= PATIENCE_MS) throw error
      const delay = WAITS_MS[Math.min(attempts, WAITS_MS.length - 1)]!
      attempts += 1
      waited += delay
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          window.removeEventListener('online', done)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, delay)
        window.addEventListener('online', done)
        signal.addEventListener('abort', done)
      })
    },
  }
}

/** The generation that was finished under each key. The server can have the item, and then it took the parts away. */
const finishes = new Map<string, string>()
const newGeneration = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Sends `file` in parts and answers what `POST /api/processing-items` would.
 * `signal` stops it and removes what went up, until `watch` is told that it is finishing.
 */
export async function uploadInParts(
  file: File, options: { key: string; folderId?: string; workId?: string; signal: AbortSignal; watch: PartsWatch; readError: (payload: unknown) => unknown },
): Promise<unknown> {
  const { signal, watch, readError } = options
  let space: StorageSpace | null = null
  const path = `/api/file-uploads/${await uploadName(file)}`
  const calm = patience()
  /** The bytes that the server has, or null when it has to be asked. */
  let at: number | null = null
  /** Names the bytes of this file. Another file can have the same upload name, and even the same number of bytes on the server. */
  const own = newGeneration()
  /** The generation of the bytes on the server, which are those of this file. */
  let held = finishes.get(options.key) ?? own
  let roomChecked = false
  let startedAgain = false
  /** A finish was sent, and nothing tells here whether it made the item. */
  let lost = finishes.has(options.key)
  let late = false
  const finishing = (now: boolean) => {
    if (late !== now) {
      late = now
      watch.finishing(now)
    }
  }
  finishing(lost)
  for (;;) {
    try {
      if (!late) signal.throwIfAborted()
      if (!space) {
        space = await storageSpace(late ? undefined : signal)
        checkSize(file, space)
      }
      if (at === null) {
        const state: Record<string, unknown> | null = await prksApiRequest(path, late ? {} : { signal }) as Record<string, unknown> | null
        const { received } = numbers(state, 'received')
        if (state?.busy === true) {
          await calm.wait(new PrksApiError(t('processing.queue.uploadFailed'), 409, 'UPLOAD_NOT_THERE'), signal)
          continue
        }
        at = Math.min(received, file.size)
        // The key of the finish tells whether the item was made, which takes the parts away.
        if (lost) at = file.size
        else if (at && state?.generation === own) held = own
        else if (at) {
          const checked = await prksApiRequest(path, { query: { check: '1' }, signal }) as Record<string, unknown> | null
          const there = numbers(checked, 'received', 'crc32')
          const same = there.received <= file.size && there.crc32 === await crc32(file, there.received, signal)
          at = same ? there.received : 0
          held = same && typeof checked?.generation === 'string' ? checked.generation : own
        }
        lost = false
        if (!roomChecked) {
          roomChecked = true
          watch.room(space, file.size - at)
          checkRoom(file.size - at, space)
        }
        watch.sent(at)
      }
      if (at < file.size) {
        const from: number = at
        const answer = await prksApiRequest(path, {
          method: 'PUT',
          body: file.slice(from, from + space.part_bytes, 'application/octet-stream'),
          query: { offset: String(from), size: String(file.size), type: file.type, generation: own, ...(from && held !== own ? { takes: held } : {}) },
          signal,
          readError,
          onUploadProgress: (sent, total) => watch.sent(from + Math.min(sent, total)),
        })
        at = numbers(answer, 'received').received
        held = own
        watch.sent(at)
        watch.waiting(false)
        calm.moved()
        continue
      }
      if (!late) signal.throwIfAborted()
      finishing(true)
      finishes.set(options.key, held)
      return await prksApiRequest(`${path}/finish`, {
        method: 'POST',
        body: JSON.stringify({ size: file.size, media_type: file.type, filename: file.name, generation: held }),
        headers: { 'Idempotency-Key': options.key, ...(options.folderId ? { 'PRKS-Folder-Id': options.folderId } : {}), ...(options.workId ? { 'PRKS-Work-Id': options.workId } : {}) },
        readError,
      })
    } catch (error) {
      if (signal.aborted && !late) {
        // The last part can have arrived without an answer, and its bytes are of this generation then.
        for (const generation of new Set([held, own])) void prksApiRequest(path, { method: 'DELETE', query: { generation } }).catch(() => undefined)
        throw signal.reason
      }
      if (!passes(error)) {
        // A refused finish made nothing, and the same key can send the file as another type.
        if (error instanceof PrksApiError && error.status < 500) finishes.delete(options.key)
        throw error
      }
      const elsewhere = error instanceof PrksApiError && error.code === 'UPLOAD_NOT_THERE'
      if (at === file.size) {
        // The sweep of old parts can take a complete file once, and it goes up again.
        if (elsewhere && startedAgain) throw error
        startedAgain ||= elsewhere
        lost = !elsewhere
        finishing(lost)
      }
      at = null
      watch.waiting(!elsewhere)
      await calm.wait(error, signal)
    }
  }
}
