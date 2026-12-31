/**
 * Typed client for `POST /api/works/video-details` (#2366): what the site of a
 * video says about it. The PRKS server asks the site; the page never does.
 */
import { PrksApiError, prksApiRequest } from './http'
import type { VideoDetailsResult } from './generated/openapi'

export type { VideoDetailsResult }

export async function readVideoDetails(url: string, signal?: AbortSignal): Promise<VideoDetailsResult> {
  const answer = await prksApiRequest('/api/works/video-details', { method: 'POST', body: JSON.stringify({ url }), signal }) as Partial<VideoDetailsResult> | null
  if (!answer || ![answer.title, answer.author, answer.picture_url].every((text) => typeof text === 'string')) {
    throw new PrksApiError('PRKS answered about the video in a form it cannot read.', 200, 'invalid_response')
  }
  return answer as VideoDetailsResult
}
