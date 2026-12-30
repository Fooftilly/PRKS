import { describe, expect, it } from 'vitest'
import { mergeRefusalMessage, mergeSummary, personDetail } from './model'
import type { PersonMergePreview } from '../../api/person-merge'

const preview: PersonMergePreview = {
  source: { id: 'P-1', name: 'Ann Lee', aliases: '' },
  target: { id: 'P-2', name: '', aliases: '' },
  plan_token: 'a'.repeat(64),
  credits: { moved: 0, shared: 0, works: 0 },
  groups: { added: [], shared: [] },
  aliases: { added: [], after: '' },
  fields: { filled: [{ field: 'first_name', value: 'Ann' }], dropped: [] },
  drafts: 2,
  portrait: 'none',
}

describe('Person merge model', () => {
  it('says only what changes', () => {
    expect(mergeSummary(preview)).toEqual([
      '(no name) has no first name, so it takes “Ann”.',
      '2 Processing drafts credit (no name) instead.',
      'Links to “Ann Lee” will open (no name).',
    ])
  })

  it('says what happens to an uploaded portrait', () => {
    expect(mergeSummary({ ...preview, portrait: 'moved' })).toContain('The portrait moves to (no name).')
    expect(mergeSummary({ ...preview, portrait: 'dropped' }))
      .toContain('(no name) keeps its own portrait, so the other one is removed.')
  })

  it('tells two Persons apart by aliases and roles, else by id', () => {
    expect(mergeSummary({ ...preview, credits: { moved: 2, shared: 1, works: 2 }, fields: { filled: [], dropped: [] },
      drafts: 0 }).slice(0, 3)).toEqual([
      'Credits on 2 files change.',
      '2 credits move to (no name).',
      '1 credit is already held by (no name), so the duplicate is removed.',
    ])
    expect(personDetail({ id: 'P-1', aliases: 'A. Lee', assigned_roles: ['Author', 'Editor'] }))
      .toBe('Aliases: A. Lee · Roles: Author, Editor')
    expect(personDetail({ id: 'P-1' })).toBe('P-1')
  })

  it('names every refusal the server sends', () => {
    for (const code of ['MERGE_SAME_PERSON', 'ENTITY_NOT_FOUND', 'PERSON_MERGED', 'MERGE_PLAN_CHANGED', 'MERGE_LINK_NOTE_TOO_LONG']) {
      expect(mergeRefusalMessage(code)).not.toContain('Check your connection')
    }
    expect(mergeRefusalMessage(null)).toContain('Check your connection')
  })
})
