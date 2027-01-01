import type { NoteTemplate } from './generated/openapi'
import { PrksApiError, prksApiRequest } from './http'
import { PRKS_REQUEST_KEY_HEADER } from './request-id'
import { closeRequestKey } from './request-outcomes'

export type { NoteTemplate }
export type NoteTemplateInput = Pick<NoteTemplate, 'name' | 'body'>

export const NOTE_TEMPLATES_PATH = '/api/note-templates'

const isTemplate = (value: unknown): value is NoteTemplate => {
  const row = value as Partial<NoteTemplate> | null
  return !!row && typeof row.id === 'string' && typeof row.name === 'string' && typeof row.body === 'string' &&
    Number.isSafeInteger(row.revision)
}

export const isNoteTemplateList = (value: unknown): value is NoteTemplate[] =>
  Array.isArray(value) && value.every(isTemplate)

function checked<T>(value: unknown, is: (value: unknown) => value is T): T {
  if (!is(value)) throw new PrksApiError('Unreadable note template.', 200, 'invalid_response')
  return value
}

const path = (id: string) => `${NOTE_TEMPLATES_PATH}/${encodeURIComponent(id)}`

export async function listNoteTemplates(signal?: AbortSignal): Promise<NoteTemplate[]> {
  return checked(await prksApiRequest(NOTE_TEMPLATES_PATH, { signal }), isNoteTemplateList)
}

/** Sent again with its `requestKey`, a create answers the first one. */
export async function createNoteTemplate({ name, body }: NoteTemplateInput, requestKey: string): Promise<NoteTemplate> {
  return checked(await prksApiRequest(NOTE_TEMPLATES_PATH, {
    method: 'POST', body: JSON.stringify({ name, body }), headers: { [PRKS_REQUEST_KEY_HEADER]: requestKey },
  }), isTemplate)
}

/** The template that an unanswered create made, or null when that create can no longer run. */
export async function closeNoteTemplateCreate(requestKey: string): Promise<NoteTemplate | null> {
  const closed = await closeRequestKey(requestKey)
  return closed.outcome === 'committed' ? checked(closed.response, isTemplate) : null
}

export async function updateNoteTemplate(
  id: string, { name, body }: NoteTemplateInput, baseRevision: number,
): Promise<NoteTemplate> {
  return checked(await prksApiRequest(path(id), {
    method: 'PATCH', body: JSON.stringify({ base_revision: baseRevision, name, body }),
  }), isTemplate)
}

export async function deleteNoteTemplate(id: string): Promise<void> {
  await prksApiRequest(path(id), { method: 'DELETE' })
}
