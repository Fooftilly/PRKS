/** A Person's own portrait picture (`PUT`/`DELETE /api/persons/:id/portrait`). Online only. */
import { prksApiRequest } from './http'

/** The profile fields a portrait change moves. */
export interface StoredPortrait {
  id: string
  image_url: string | null
  portrait: string | null
  /** The revision that the next change names. */
  image_url_revision: number
}

function stored(value: unknown): StoredPortrait {
  const row = value as Partial<StoredPortrait> | null
  if (!row || typeof row.id !== 'string' || typeof row.image_url_revision !== 'number') throw new Error('PRKS answered an unexpected portrait.')
  return { id: row.id, image_url: row.image_url ?? '', portrait: row.portrait ?? null, image_url_revision: row.image_url_revision }
}

const path = (personId: string) => `/api/persons/${encodeURIComponent(personId)}/portrait`

export async function putPortrait(personId: string, picture: Blob, base: number): Promise<StoredPortrait> {
  return stored(await prksApiRequest(path(personId), { method: 'PUT', query: { base_revision: String(base) }, body: picture }))
}

export async function deletePortrait(personId: string, base: number): Promise<StoredPortrait> {
  return stored(await prksApiRequest(path(personId), { method: 'DELETE', query: { base_revision: String(base) } }))
}
