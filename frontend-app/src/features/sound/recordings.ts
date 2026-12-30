import { reactive } from 'vue'
import type { Recording, TimeMark, TranscriptName } from '../../api/recordings'
import type { ReadingPlace } from '../../api/generated/openapi'

export interface WorkSound {
  readonly workId: string
  readonly assetId: string
  readonly recording: Recording
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
}

/** One copy of each recording, so that two panes with the same file show the same marks. */
const open = new Map<string, Recording>()

/** The recording as the file's record brought it just now, or as a newer answer told it: a record can be read before a change and arrive after it. */
export function soundOfWork(work: Record<string, unknown>): WorkSound | null {
  const read = work.recording as Recording | null | undefined
  const assetId = /^\/api\/assets\/([^/]+)\/content/.exec(read?.url ?? '')?.[1]
  if (!read || !assetId) return null
  let recording = open.get(assetId)
  if (recording) {
    if (read.changed >= recording.changed) Object.assign(recording, read)
  } else open.set(assetId, recording = reactive({ ...read }))
  return { workId: String(work.id ?? ''), assetId, recording, left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}

/** After every change that the server kept: `changed` is from its answer. */
export function recordingChanged({ workId, recording }: Pick<WorkSound, 'workId' | 'recording'>, changed: number): void {
  recording.changed = Math.max(recording.changed, changed)
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
}

export function putTranscript(recording: Recording, one: TranscriptName): void {
  const has = recording.transcripts.some(({ id }) => id === one.id)
  recording.transcripts = has ? recording.transcripts.map((kept) => (kept.id === one.id ? one : kept)) : [...recording.transcripts, one]
}

export function dropTranscript(recording: Recording, id: string): void {
  recording.transcripts = recording.transcripts.filter((one) => one.id !== id)
}

export function putMark(recording: Recording, mark: TimeMark): void {
  recording.marks = [...recording.marks.filter((one) => one.id !== mark.id), mark]
    .sort((one, other) => one.at_ms - other.at_ms || (one.id < other.id ? -1 : 1))
}

export function dropMark(recording: Recording, id: string): void {
  recording.marks = recording.marks.filter((one) => one.id !== id)
}
