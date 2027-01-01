import { reactive } from 'vue'
import type { Recording, RecordingState } from '../../api/recordings'
import type { ReadingPlace } from '../../api/generated/openapi'

export interface WorkSound {
  readonly workId: string
  readonly assetId: string
  readonly recording: Recording
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
}

/** One copy of each recording, so that two panes with the same file show the same marks. */
const open = new Map<string, { recording: Recording; read: Recording }>()

// A restored backup can be older than what is shown: its record counts whatever its time.
window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type === 'epoch') for (const { recording, read } of open.values()) Object.assign(recording, read, { changed: 0 })
})

/** The recording as the file's record brought it just now, or as a newer answer told it: a record can be read before a change and arrive after it. */
export function soundOfWork(work: Record<string, unknown>): WorkSound | null {
  const read = work.recording as Recording | null | undefined
  const assetId = /^\/api\/assets\/([^/]+)\/content/.exec(read?.url ?? '')?.[1]
  if (!read || !assetId) return null
  const recording = open.get(assetId)?.recording ?? reactive({ ...read })
  if (read.changed >= recording.changed) Object.assign(recording, read)
  open.set(assetId, { recording, read })
  return { workId: String(work.id ?? ''), assetId, recording, left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}

/** What a write answered, also a refused one. A later change can be shown already. */
export function takeState({ workId, recording }: Pick<WorkSound, 'workId' | 'recording'>, state: RecordingState): void {
  if (state.changed >= recording.changed) Object.assign(recording, state)
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
}
