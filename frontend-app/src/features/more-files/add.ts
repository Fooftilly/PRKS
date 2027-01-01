import { reactive } from 'vue'
import { OTHER_FILE } from '../../api/file-uploads'
import { readFiles } from '../../api/more-files'
import { processingErrorMessage, uploadProcessingItem } from '../../api/processing-items'
import { newRequestId } from '../../api/request-id'
import { isAbortError, PrksApiError } from '../../api/http'
import { t, type LiveText } from '../../i18n'
import { fileKind, typeOfKind, type KnownFile } from '../add-source/file-kind'
import { largeUploads } from '../add-source/large-uploads'
import { putRead } from './files'

export interface AddedFile {
  readonly file: File
  readonly key: string
  /** From 0 to 1. A large file tells it in `largeUploads`. */
  sent: number
  failure: LiveText | null
  /** The server could not read it as what its first bytes say, so it is only kept. */
  onlyKept: boolean
}

const NOT_READ: ReadonlySet<string | null> = new Set([
  'PROCESSING_PICTURE_UNREADABLE', 'PROCESSING_PICTURE_TOO_LARGE', 'PROCESSING_NOT_THE_PICTURE', 'PROCESSING_NOT_THE_SOUND', 'PROCESSING_NOT_THE_VIDEO', 'PROCESSING_NOT_THE_EBOOK', 'PROCESSING_NOT_THE_TEXT',
])

/** The files on their way to each source. They go on while the person works elsewhere. */
const adding = reactive(new Map<string, AddedFile[]>())
export const addingTo = (workId: string): readonly AddedFile[] => adding.get(workId) ?? []

/** The offline copy and the lists have the files from before the change. */
export function filesChanged(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  // Each card of a source tells how many files it has.
  window.prksMarkWorkBrowseDisplayChanged?.()
  window.prksMarkFoldersDomainChanged?.()
  window.prksMarkPeopleDomainChanged?.()
}

/** The file under the type that PRKS reads, else as one that it only keeps. What the system calls it can be wrong. */
const typed = ({ file, onlyKept }: AddedFile, kind: KnownFile) =>
  new File([file], file.name, { type: (!onlyKept && typeOfKind(kind)) || OTHER_FILE, lastModified: file.lastModified })

async function send(workId: string, one: AddedFile): Promise<void> {
  one.failure = null
  one.sent = 0
  try {
    const known = await fileKind(one.file)
    const { kind } = known
    if (kind === 'empty' || kind === 'unreadable') {
      one.failure = () => t(`addSource.refused.${kind}`)
      return
    }
    await uploadProcessingItem(typed(one, known), one.key, { workId, onProgress: (sent, total) => { one.sent = sent / (total || 1) } })
  } catch (error) {
    if (isAbortError(error)) return drop(workId, one)
    if (!one.onlyKept && error instanceof PrksApiError && NOT_READ.has(error.code)) {
      one.onlyKept = true
      return send(workId, one)
    }
    const reason = processingErrorMessage(error, t('moreFiles.notAdded'))
    one.failure = () => reason
    return
  }
  filesChanged(workId)
  try {
    putRead(workId, await readFiles(workId))
    drop(workId, one)
  } catch {
    one.failure = () => t('moreFiles.addedNotRead')
  }
}

const drop = (workId: string, one: AddedFile) => leaveOut(workId, one.key)

/** Takes a file that was not added off the list. */
export function leaveOut(workId: string, key: string): void {
  const now = adding.get(workId)?.filter((one) => one.key !== key) ?? []
  if (now.length) adding.set(workId, now)
  else adding.delete(workId)
}

const running = new Map<string, Promise<void>>()

/** One file after the other. A file that is refused does not stop the next one. */
function queue(workId: string, files: readonly AddedFile[]): void {
  for (const one of files) {
    const before = running.get(workId) ?? Promise.resolve()
    const next = before.then(() => send(workId, one))
    running.set(workId, next)
    void next.finally(() => { if (running.get(workId) === next) running.delete(workId) })
  }
}

export function addFiles(workId: string, files: readonly File[]): void {
  const rows = reactive(files.map((file): AddedFile => ({ file, key: newRequestId(), sent: 0, failure: null, onlyKept: false }))) as AddedFile[]
  adding.set(workId, [...addingTo(workId), ...rows])
  queue(workId, rows)
}

/** The same key: a file that arrived although its answer did not is not added twice. */
export function tryAgain(workId: string, key: string): void {
  const one = adding.get(workId)?.find((row) => row.key === key)
  if (!one?.failure) return
  one.failure = null
  queue(workId, [one])
}

export const largeOf = (key: string) => largeUploads.find((one) => one.key === key)
