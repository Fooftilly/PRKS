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

function conflict(payload: unknown): RecordingState | null {
  return (payload as { recording?: RecordingState | null } | null)?.recording ?? null
}

async function change(run: () => Promise<unknown>): Promise<RecordingState> {
  try {
    return await run() as RecordingState
  } catch (error) {
    if (error instanceof PrksApiError && error.code === 'MARK_CHANGED') throw new MarkChanged(error.detail as RecordingState)
    if (error instanceof PrksApiError && error.code === 'TRANSCRIPT_CHANGED') throw new TranscriptChanged(error.detail as RecordingState)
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

export function readTranscript(assetId: string, id: string, signal: AbortSignal): Promise<Transcript> {
  return prksApiRequest(path(assetId, `transcripts/${encodeURIComponent(id)}`), { signal }) as Promise<Transcript>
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
