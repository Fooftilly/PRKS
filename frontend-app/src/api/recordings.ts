import { PrksApiError, prksApiRequest } from './http'
import { newRequestId } from './request-id'
import type { components } from './generated/openapi'

export type Recording = components['schemas']['Recording']
export type TimeMark = components['schemas']['TimeMark']
export type RecordingState = components['schemas']['RecordingState']

const path = (assetId: string, tail: string) => `/api/assets/${encodeURIComponent(assetId)}/${tail}`

export const newMarkId = (): string => `MK-${newRequestId().replace(/-/g, '').toUpperCase()}`

/** Another tab or member changed the mark first; `recording` shows it as it is, or without it. */
export class MarkChanged extends Error {
  constructor(readonly recording: RecordingState) {
    super('The mark changed.')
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
    throw error
  }
}

export function saveMeasure(assetId: string, durationMs: number, bars: number[] | null, signal?: AbortSignal): Promise<RecordingState> {
  return change(() => prksApiRequest(path(assetId, 'recording'), { method: 'PUT', body: JSON.stringify({ duration_ms: durationMs, bars }), signal }))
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
