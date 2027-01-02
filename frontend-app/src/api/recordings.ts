import { PrksApiError, prksApiRequest } from './http'
import { newRequestId } from './request-id'
import type { components } from './generated/openapi'

export type Recording = components['schemas']['Recording']
export type TimeMark = components['schemas']['TimeMark']
export type TranscriptName = components['schemas']['TranscriptName']
export type TranscriptCue = components['schemas']['TranscriptCue']
export type Transcript = components['schemas']['Transcript']
export type RecordingState = components['schemas']['RecordingState']

const path = (assetId: string, tail: string) => `/api/assets/${encodeURIComponent(assetId)}/${tail}`

const newId = (prefix: string) => `${prefix}-${newRequestId().replace(/-/g, '').toUpperCase()}`
export const newMarkId = (): string => newId('MK')
export const newTranscriptId = (): string => newId('TR')

/** Another tab or member changed the mark first; `recording` shows it as it is, or without it. */
export class MarkChanged extends Error {
  constructor(readonly recording: RecordingState) {
    super('The mark changed.')
  }
}

/** The same for a transcript. */
export class TranscriptChanged extends Error {
  constructor(readonly recording: RecordingState) {
    super('The transcript changed.')
  }
}

const unreadable = () => new PrksApiError('Unreadable recording.', 200, 'invalid_response')
const fieldsOf = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
const isTime = (value: unknown) => value == null || typeof value === 'number'
const isListed = (value: unknown): boolean => {
  const { id, name, revision } = fieldsOf(value)
  return typeof id === 'string' && typeof name === 'string' && typeof revision === 'number'
}
const isMark = (value: unknown) => isListed(value) && typeof fieldsOf(value).at_ms === 'number'
const isCue = (value: unknown) => {
  const { at_ms, end_ms, text } = fieldsOf(value)
  return typeof text === 'string' && isTime(at_ms) && isTime(end_ms)
}
const isListOf = (value: unknown, is: (one: unknown) => boolean) => Array.isArray(value) && value.every(is)

function stateOf(value: unknown): RecordingState | null {
  const { changed, duration_ms, marks, transcripts } = fieldsOf(value)
  return typeof changed === 'number' && isTime(duration_ms) && isListOf(marks, isMark) && isListOf(transcripts, isListed)
    ? value as RecordingState : null
}

const conflict = (payload: unknown): RecordingState | null => stateOf(fieldsOf(payload).recording)

async function change(run: () => Promise<unknown>): Promise<RecordingState> {
  try {
    const state = stateOf(await run())
    if (!state) throw unreadable()
    return state
  } catch (error) {
    const state = error instanceof PrksApiError ? error.detail as RecordingState | null : null
    if (state && (error as PrksApiError).code === 'MARK_CHANGED') throw new MarkChanged(state)
    if (state && (error as PrksApiError).code === 'TRANSCRIPT_CHANGED') throw new TranscriptChanged(state)
    throw error
  }
}

export function saveMeasure(assetId: string, durationMs: number, bars: number[] | null, signal?: AbortSignal): Promise<RecordingState> {
  return change(() => prksApiRequest(path(assetId, 'recording'), { method: 'PUT', body: JSON.stringify({ duration_ms: durationMs, bars }), signal }))
}

/** `chosen`: false for the picture that this browser took by itself, which replaces no other. */
export function saveCover(assetId: string, pictureId: string, chosen: boolean): Promise<RecordingState> {
  return change(() => prksApiRequest(path(assetId, 'cover'), { method: 'PUT', body: JSON.stringify({ picture_id: pictureId, chosen }) }))
}

/** Whether the server sends the file. */
export async function soundIsThere(url: string): Promise<boolean> {
  const { pathname, searchParams } = new URL(url, location.origin)
  try {
    await prksApiRequest(pathname, { method: 'HEAD', query: Object.fromEntries(searchParams) })
    return true
  } catch {
    return false
  }
}

/** `revision` is null for a new mark. The same request can be sent again. */
export function saveMark(assetId: string, mark: { id: string; at_ms: number; name: string; revision: number | null }): Promise<RecordingState> {
  const { id, ...body } = mark
  return change(() => prksApiRequest(path(assetId, `marks/${id}`), { method: 'PUT', body: JSON.stringify(body), readError: conflict }))
}

export function deleteMark(assetId: string, mark: TimeMark): Promise<RecordingState> {
  return change(() => prksApiRequest(path(assetId, `marks/${mark.id}`), { method: 'DELETE', query: { revision: String(mark.revision) }, readError: conflict }))
}

export async function readTranscript(assetId: string, id: string, signal: AbortSignal): Promise<Transcript> {
  const answer = await prksApiRequest(path(assetId, `transcripts/${encodeURIComponent(id)}`), { signal })
  if (!isListed(answer) || !isListOf(fieldsOf(answer).cues, isCue)) throw unreadable()
  return answer as Transcript
}

/** `revision` is null for a new transcript. The same request can be sent again. */
export function saveTranscript(
  assetId: string, transcript: { id: string; name: string; cues: readonly TranscriptCue[]; revision: number | null },
): Promise<RecordingState> {
  const { id, ...body } = transcript
  return change(() => prksApiRequest(path(assetId, `transcripts/${id}`), { method: 'PUT', body: JSON.stringify(body), readError: conflict }))
}

export function deleteTranscript(assetId: string, { id, revision }: TranscriptName): Promise<RecordingState> {
  return change(() => prksApiRequest(path(assetId, `transcripts/${encodeURIComponent(id)}`), {
    method: 'DELETE', query: { revision: String(revision) }, readError: conflict,
  }))
}
