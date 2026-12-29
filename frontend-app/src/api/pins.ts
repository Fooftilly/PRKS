import { prksApiRequest } from './http'
import type { Pins, PinsUpdated, PinsUpdateRequest } from './generated/openapi'

export async function fetchPins(): Promise<Pins> {
  return await prksApiRequest('/api/pins') as Pins
}

export async function sendPinChanges(change: PinsUpdateRequest): Promise<PinsUpdated> {
  return await prksApiRequest('/api/pins', { method: 'PUT', body: JSON.stringify(change) }) as PinsUpdated
}
