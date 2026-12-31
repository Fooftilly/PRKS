import { reactive } from 'vue'
import { OTHER_FILE } from '../../api/file-uploads'
import { readFiles } from '../../api/more-files'
import { newUploadKey, processingErrorMessage, uploadProcessingItem } from '../../api/processing-items'
import { isAbortError } from '../../api/http'
import { t, type LiveText } from '../../i18n'
import { asKnown, fileKind } from '../add-source/file-kind'
import { largeUploads } from '../add-source/large-uploads'
import { isBookType } from '../book/formats'
import { isPictureType } from '../pictures/formats'
import { isSoundType } from '../sound/formats'
import { isTextType } from '../text-file/formats'
import { isVideoType } from '../video-file/formats'
import { putRead } from './files'

export interface AddedFile {
  readonly file: File
  readonly key: string
  /** From 0 to 1. A large file tells it in `largeUploads`. */
  sent: number
  failure: LiveText | null
}

/** The files on their way to each source. They go on while the person works elsewhere. */
const adding = reactive(new Map<string, AddedFile[]>())
export const addingTo = (workId: string): readonly AddedFile[] => adding.get(workId) ?? []

/** The offline copy and the lists have the files from before the change. */
export function filesChanged(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  window.prksMarkWorksBrowseChanged?.()
}

/** The file under the type that PRKS reads, else as one that it only keeps. */
async function typed(file: File): Promise<File> {
  const kind = await fileKind(file)
  const known = kind.kind === 'pdf' ? new File([file], file.name, { type: 'application/pdf', lastModified: file.lastModified }) : asKnown(file, kind)
  if (kind.kind === 'pdf' || isSoundType(known.type) || isVideoType(known.type) || isPictureType(known.type) || isBookType(known.type) || isTextType(known.type)) return known
  return new File([file], file.name, { type: OTHER_FILE, lastModified: file.lastModified })
}

async function send(workId: string, one: AddedFile): Promise<void> {
  one.failure = null
  one.sent = 0
  try {
    const { kind } = await fileKind(one.file)
    if (kind === 'empty' || kind === 'unreadable') {
      one.failure = () => t(`addSource.refused.${kind}`)
      return
    }
    await uploadProcessingItem(await typed(one.file), one.key, { workId, onProgress: (sent, total) => { one.sent = sent / (total || 1) } })
  } catch (error) {
    if (isAbortError(error)) return drop(workId, one)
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
  const rows = reactive(files.map((file): AddedFile => ({ file, key: newUploadKey(), sent: 0, failure: null }))) as AddedFile[]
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
