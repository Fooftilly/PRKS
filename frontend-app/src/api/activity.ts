import { prksApiRequest } from './http'
import type { Activity, ActivityUpdateRequest } from './generated/openapi'

export async function fetchActivity(): Promise<Activity> {
  return await prksApiRequest('/api/activity') as Activity
}

export async function sendActivity(change: Partial<ActivityUpdateRequest> & { user_id: string }): Promise<Activity> {
  return await prksApiRequest('/api/activity', { method: 'PUT', body: JSON.stringify(change) }) as Activity
}
