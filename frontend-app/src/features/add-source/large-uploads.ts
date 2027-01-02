import { reactive, watch } from 'vue'
import { uploadInParts } from '../../api/file-uploads'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'

/** One large file on its way to the server. */
export interface LargeUpload {
  readonly file: File
  readonly key: string
  sent: number
  /** Whether it waits for the connection. */
  waiting: boolean
  /** The server makes the item, so there is nothing to stop any more. */
  finishing: boolean
  /** What the server has free for new files once this one is there, and whether that is little. Null until it told. */
  after: { free: number; low: boolean } | null
  /** Where and when the bytes began to flow, for the time that is left. */
  from: { sent: number; at: number } | null
  readonly stop: () => void
}

/** Less than this share of the disk is little. */
const LOW_SHARE = 0.1

/** Every large file that goes up now, whichever page began it: the person can go on working meanwhile. */
export const largeUploads: LargeUpload[] = reactive([])

watch(() => largeUploads.length > 0, (sending) => {
  pageLeaveGuard().sync('large-upload', sending, () => largeUploads.length > 0)
}, { flush: 'sync' })

export function largeUploadsOf(files: readonly (File | null)[]): LargeUpload[] {
  return largeUploads.filter(({ file }) => files.includes(file))
}

/** `file` is the one that the person chose, `known` the same under the type it goes up with. */
export async function sendLarge(file: File, known: File, key: string, into: { folderId?: string; workId?: string }, readError: (payload: unknown) => unknown): Promise<unknown> {
  const stop = new AbortController()
  largeUploads.push({ file, key, sent: 0, waiting: false, finishing: false, after: null, from: null, stop: () => stop.abort() })
  const own = largeUploads.at(-1)!
  try {
    return await uploadInParts(known, {
      key, folderId: into.folderId, workId: into.workId, signal: stop.signal, readError,
      watch: {
        room({ free_bytes: free, total_bytes: total }, missing) {
          const left = free - missing
          if (left >= 0) own.after = { free: left, low: left < total * LOW_SHARE }
        },
        sent(bytes) {
          own.sent = bytes
          own.from ??= { sent: bytes, at: Date.now() }
        },
        waiting(waits) {
          own.waiting = waits
          if (waits) own.from = null
        },
        finishing(late) {
          own.finishing = late
        },
      },
    })
  } finally {
    largeUploads.splice(largeUploads.indexOf(own), 1)
  }
}

/** Stops the upload under `key`, if it is a large one that still runs. */
export function stopLarge(key: string): void {
  largeUploads.find((one) => one.key === key)?.stop()
}

/** Seconds until the end at the speed so far; null while it is too early to tell. */
export function secondsLeft({ file, sent, from }: LargeUpload, now = Date.now()): number | null {
  const seconds = from ? (now - from.at) / 1000 : 0
  return from && seconds >= 3 && sent > from.sent ? ((file.size - sent) * seconds) / (sent - from.sent) : null
}
