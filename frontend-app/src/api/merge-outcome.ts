import { PrksApiError } from './http'

/** True when PRKS answered a merge with a refusal, so nothing was merged. */
export function mergeRefused(error: unknown): boolean {
  if (!(error instanceof PrksApiError)) return false
  return (error.status >= 400 && error.status < 500) || error.code === 'coordinator_unavailable'
}
