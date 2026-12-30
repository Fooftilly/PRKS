import { PrksApiError, prksApiRequest } from './http'
import { newRequestId } from './request-id'
import type { components } from './generated/openapi'

export type Recording = components['schemas']['Recording']
export type TimeMark = components['schemas']['TimeMark']
export type TranscriptName = components['schemas']['TranscriptName']
export type TranscriptKept = components['schemas']['TranscriptKept']
export type TranscriptCue = components['schemas']['TranscriptCue']
export type Transcript = components['schemas']['Transcript']
export type TimeMarkKept = components['schemas']['TimeMarkKept']

const path = (assetId: string, tail: string) => `/api/assets/${encodeURIComponent(assetId)}/${tail}`

const newId = (prefix: string) => `${prefix}-${newRequestId().replace(/-/g, '').toUpperCase()}`
export const newMarkId = (): string => newId('MK')
export const newTranscriptId = (): string => newId('TR')

/** Another tab or member changed the mark first; `now` is what it is, or null when it is gone. */
export class MarkChanged extends Error {
  constructor(readonly now: TimeMark | null) {
    super('The mark changed.')
  }
}

/** The same for a transcript. */
export class TranscriptChanged extends Error {
  constructor(readonly now: TranscriptName | null) {
    super('The transcript changed.')
  }
}

function conflict(payload: unknown): TimeMark | null {
  return (payload as { mark?: TimeMark | null } | null)?.mark ?? null
}

async function change<T>(run: () => Promise<unknown>): Promise<T> {
  try {
    return await run() as T
  } catch (error) {
    if (error instanceof PrksApiError && error.code === 'MARK_CHANGED') throw new MarkChanged(error.detail as TimeMark | null)
    if (error instanceof PrksApiError && error.code === 'TRANSCRIPT_CHANGED') throw new TranscriptChanged(error.detail as TranscriptName | null)
    throw error
  }
}

export async function saveMeasure(assetId: string, durationMs: number, bars: number[] | null, signal?: AbortSignal): Promise<number> {
  const { changed } = await prksApiRequest(path(assetId, 'recording'), { method: 'PUT', body: JSON.stringify({ duration_ms: durationMs, bars }), signal }) as { changed: number }
  return changed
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
export function saveMark(assetId: string, mark: { id: string; at_ms: number; name: string; revision: number | null }): Promise<TimeMarkKept> {
  const { id, ...body } = mark
  return change(() => prksApiRequest(path(assetId, `marks/${id}`), { method: 'PUT', body: JSON.stringify(body), readError: conflict }))
}

export async function deleteMark(assetId: string, mark: TimeMark): Promise<number> {
  const { changed } = await change<{ changed: number }>(() => prksApiRequest(path(assetId, `marks/${mark.id}`), { method: 'DELETE', query: { revision: String(mark.revision) }, readError: conflict }))
  return changed
}

const transcriptNow = (payload: unknown) => (payload as { transcript?: TranscriptName | null } | null)?.transcript ?? null

export function readTranscript(assetId: string, id: string, signal: AbortSignal): Promise<Transcript> {
  return prksApiRequest(path(assetId, `transcripts/${encodeURIComponent(id)}`), { signal }) as Promise<Transcript>
}

/** `revision` is null for a new transcript. The same request can be sent again. */
export function saveTranscript(
  assetId: string, transcript: { id: string; name: string; cues: readonly TranscriptCue[]; revision: number | null },
): Promise<TranscriptKept> {
  const { id, ...body } = transcript
  return change(() => prksApiRequest(path(assetId, `transcripts/${id}`), { method: 'PUT', body: JSON.stringify(body), readError: transcriptNow }))
}

export async function deleteTranscript(assetId: string, { id, revision }: TranscriptName): Promise<number> {
  const { changed } = await change<{ changed: number }>(() => prksApiRequest(path(assetId, `transcripts/${encodeURIComponent(id)}`), {
    method: 'DELETE', query: { revision: String(revision) }, readError: transcriptNow,
  }))
  return changed
}
