/** Client for `/api/dictionaries` (#2349): the dictionaries of the Library, and a looked-up word. */
import { PrksApiError, prksApiRequest } from './http'
import type { Dictionary, DictionaryEntry, DictionaryList, LookedUpWord, NearWord } from './generated/openapi'

export type { Dictionary, DictionaryEntry, LookedUpWord, NearWord }
export type DictionaryLanguage = Dictionary['language']

const PATH = '/api/dictionaries'

function invalid(): PrksApiError {
  return new PrksApiError('Could not read the dictionaries.', 200, 'invalid_response')
}

function list(value: unknown): Dictionary[] {
  const rows = (value as DictionaryList | null)?.dictionaries
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.language !== 'string' || typeof row.state !== 'string')) throw invalid()
  return rows
}

export async function listDictionaries(signal?: AbortSignal): Promise<Dictionary[]> {
  return list(await prksApiRequest(PATH, { signal }))
}

export async function addDictionary(language: DictionaryLanguage): Promise<Dictionary[]> {
  return list(await prksApiRequest(`${PATH}/${language}`, { method: 'PUT' }))
}

export async function removeDictionary(language: DictionaryLanguage): Promise<Dictionary[]> {
  return list(await prksApiRequest(`${PATH}/${language}`, { method: 'DELETE' }))
}

export async function lookUpWord(
  text: string, languages: { work: string; app: string }, signal?: AbortSignal,
): Promise<LookedUpWord> {
  const found = (await prksApiRequest(`${PATH}/word`, { query: { text, ...languages }, signal })) as LookedUpWord | null
  if (!found || !Array.isArray(found.entries) || !Array.isArray(found.nearest) || !Array.isArray(found.dictionaries)) throw invalid()
  return found
}
