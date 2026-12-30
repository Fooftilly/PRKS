import type { LookupResult } from '../../api/metadata-lookup'
import type { Identifier } from '../../domain/identifiers'
import { newPersonNamed, peopleNamed, type NewPerson } from '../create-forms/person-options'
import { PUBLICATION_FIELDS, runtime, type PersonRow, type RoleLink } from '../create-forms/new-file/runtime'

/** One author string of a look-up: "Marin, Ana; Kovac, Boris". */
export const namesIn = (text: string): string[] => text.split(';').map(name => name.trim()).filter(Boolean)

/** Everybody in People, those who wait to be sent included. A list that may miss somebody would make them twice. */
async function everyPerson(): Promise<PersonRow[]> {
  const read = await runtime().prksOfflinePeopleFetch?.()
  if (read?.source !== 'server' || !read.value) throw new Error('People could not be read')
  return read.value
}

/** Saves a found file without a PDF. Known people are linked, unknown ones are created with it. */
export async function createReference(identifier: Identifier, found: LookupResult, folderId: string): Promise<string> {
  const w = runtime()
  const { fields } = found
  const names = namesIn(fields.author_text || '')
  const persons = names.length ? await everyPerson() : []
  if (!w.prksCreateWorkDurably) throw new Error('PRKS is not ready')
  const matches = names.map(name => ({ name, known: peopleNamed(persons, name) }))
  // One name of several people: a guess can link the wrong one, so all authors stay text.
  const unclear = matches.some(({ known }) => known.length > 1)
  const people: NewPerson[] = []
  const roles: RoleLink[] = []
  for (const { name, known } of unclear ? [] : matches) {
    const person = known[0] ?? newPersonNamed(name)
    if (roles.some(role => role.person_id === person.id)) continue
    if (!known.length) people.push(person as NewPerson)
    roles.push({ person_id: String(person.id), role_type: 'Author', credit_name: '' })
  }
  const date = fields.published_date || ''
  const batch = await w.prksCreateWorkDurably({
    title: fields.title || identifier.value,
    status: 'Not Started',
    doc_type: fields.doc_type || 'article',
    abstract: fields.abstract || '',
    author_text: unclear ? names.join('; ') : '',
    year: fields.year || '',
    published_date: w.prksParsePublishedDateInput?.(date) || date,
    urldate: '',
    private_notes: '',
    thumb_url: '',
    source: null,
    folder_id: folderId,
    playlist_id: '',
    roles,
    ...Object.fromEntries(PUBLICATION_FIELDS.map(field => [field, fields[field] || ''])),
    [identifier.kind]: fields[identifier.kind] || identifier.value,
  }, { tags: [], people })
  const id = batch?.create?.entity_id
  if (!id) throw new Error('No file was created')
  return id
}
