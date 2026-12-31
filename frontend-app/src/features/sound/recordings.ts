import { reactive } from 'vue'
import type { Recording, RecordingState } from '../../api/recordings'
import type { MoreFile, ReadingPlace } from '../../api/generated/openapi'
import { workCardsChanged } from '../work/managed-pdf-changed'

export interface WorkSound {
  readonly workId: string
  readonly assetId: string
  readonly recording: Recording
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
}

/** One copy of each recording, so that two panes with the same file show the same marks. */
const open = new Map<string, Recording>()

function held(assetId: string, read: Recording): Recording {
  let recording = open.get(assetId)
  if (recording) {
    if (read.changed >= recording.changed) Object.assign(recording, read)
  } else open.set(assetId, recording = reactive({ ...read }))
  return recording
}

/** The recording of a further file of a source. */
export const soundOfFile = (workId: string, { asset_id: assetId, recording }: MoreFile): WorkSound =>
  ({ workId, assetId, recording: held(assetId, recording!), left: null })

/** The recording as the file's record brought it just now, or as a newer answer told it: a record can be read before a change and arrive after it. */
export function soundOfWork(work: Record<string, unknown>): WorkSound | null {
  const read = work.recording as Recording | null | undefined
  const assetId = /^\/api\/assets\/([^/]+)\/content/.exec(read?.url ?? '')?.[1]
  if (!read || !assetId) return null
  return { workId: String(work.id ?? ''), assetId, recording: held(assetId, read), left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}

/** What a write answered, also a refused one. A later change can be shown already. */
export function takeState({ workId, recording }: Pick<WorkSound, 'workId' | 'recording'>, state: RecordingState): void {
  if (state.changed >= recording.changed) Object.assign(recording, state)
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
}

/** The same for the length and the cover, which the cards show too. */
export function takeCardState(sound: Pick<WorkSound, 'workId' | 'recording'>, state: RecordingState): void {
  takeState(sound, state)
  workCardsChanged()
}
