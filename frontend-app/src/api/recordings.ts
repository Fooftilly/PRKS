import { PrksApiError, prksApiRequest } from './http'
import { newRequestId } from './request-id'
import type { components } from './generated/openapi'

export type Recording = components['schemas']['Recording']
export type TimeMark = components['schemas']['TimeMark']
export type TimeMarkKept = components['schemas']['TimeMarkKept']

const path = (assetId: string, tail: string) => `/api/assets/${encodeURIComponent(assetId)}/${tail}`

export const newMarkId = (): string => `MK-${newRequestId().replace(/-/g, '').toUpperCase()}`

/** Another tab or member changed the mark first; `now` is what it is, or null when it is gone. */
export class MarkChanged extends Error {
  constructor(readonly now: TimeMark | null) {
    super('The mark changed.')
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
