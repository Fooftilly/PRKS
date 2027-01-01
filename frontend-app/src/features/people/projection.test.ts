import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { buildPeopleIndexProjection, buildPersonDetailProjection, personDetailFromRow, personWorkCredit } from './projection'

const ada = {
  id: 'P1',
  first_name: 'Ada',
  last_name: 'Lovelace',
  aliases: 'A. Lovelace',
  about: 'Mathematician',
  birth_date: '1815-12-10',
  death_date: '1852',
  assigned_roles: ['Author', 'Editor'],
  groups: [{ id: 'G1', name: 'Analysts' }],
  image_url: 'https://example.test/ada.jpg',
  link_wikipedia: 'https://example.test/wiki',
  link_stanford_encyclopedia: '',
  link_iep: '',
  links_other: '[Notes](https://example.test/notes)',
  works: [
    {
      id: 'W1',
      title: 'Notes on the engine',
      role_type: 'Author',
      order_index: 0,
      credit_name: 'Ada',
      file_path: '/api/assets/AS-notes-pdf/content',
      status: 'read',
      doc_type: 'article',
      year: '1843',
      file_size_bytes: 1200,
      thumb_page: 2,
    },
  ],
}

describe('People projections', () => {
  it('keeps the full collection in a role view', () => {
    const projection = buildPeopleIndexProjection({
      items: [ada, { id: 'P2', first_name: 'Grace', last_name: 'Hopper', assigned_roles: ['Reviewer'] }],
      roleFilter: 'Author',
      generation: 3,
    })
    expect(projection.availability).toBe('ready')
    expect(projection.people.map((person) => person.id)).toEqual(['P1', 'P2'])
    expect(projection.roleFilter).toBe('Author')
    expect(projection.generation).toBe(3)
  })

  it('distinguishes unavailable from an unknown role', () => {
    expect(buildPeopleIndexProjection({ availability: 'unavailable', items: [ada] }).availability).toBe('unavailable')
    expect(buildPeopleIndexProjection({ availability: 'unavailable', items: [ada] }).people).toEqual([])
    expect(buildPeopleIndexProjection({ unknownRole: true, items: [ada] }).availability).toBe('unknown-role')
    expect(buildPeopleIndexProjection({ unknownRole: true, items: [ada] }).people).toEqual([])
  })

  it('projects detail fields, works, and links', () => {
    const person = personDetailFromRow(ada)
    expect(person?.fields.birth_date).toBe('10/12/1815')
    expect(person?.fields.death_date).toBe('1852')
    expect(person?.works[0]?.title).toBe('Notes on the engine')
    expect(person?.works[0]?.roleType).toBe('Author')
    expect(person?.works[0]?.filePath).toBe('/api/assets/AS-notes-pdf/content')
    expect(person?.works[0]?.status).toBe('read')
    expect(person?.works[0]?.docType).toBe('article')
    expect(person?.works[0]?.year).toBe('1843')
    expect(person?.works[0]?.sizeBytes).toBe(1200)
    expect(person?.works[0]?.thumbPage).toBe(2)
    expect(person?.groups[0]?.name).toBe('Analysts')
    expect(person?.links.map((link) => link.label())).toEqual(['Wikipedia', 'Notes'])
    window.prksI18n!.setPreference('en-XA')
    try {
      expect(person?.links.map((link) => link.label())).toEqual([expect.stringContaining('⟦'), 'Notes'])
    } finally {
      window.prksI18n!.setPreference('en')
    }
    expect(person?.links.map((link) => link.label())).toEqual(['Wikipedia', 'Notes'])
    expect(person?.referenceCount).toBe(2)
  })

  it('gives a link only for an http or https address', () => {
    const person = personDetailFromRow({
      ...ada,
      link_wikipedia: 'javascript:alert(1)',
      link_iep: ' HTTPS://example.test/iep ',
      links_other: ['[Run](javascript:alert(1))', 'data:text/html,x', 'vbscript:x', 'http://example.test/a'].join('\n'),
    })
    expect(person?.links.map((link) => link.href)).toEqual(['HTTPS://example.test/iep', 'http://example.test/a'])
  })

  it('does not turn a missing person into unavailable', () => {
    const missing = buildPersonDetailProjection({ availability: 'ready', person: null, personId: 'gone' })
    expect(missing.availability).toBe('not-found')
    expect(missing.person).toBeNull()
    const offline = buildPersonDetailProjection({
      availability: 'unavailable',
      person: ada,
      personId: 'P1',
    })
    expect(offline.availability).toBe('unavailable')
    expect(offline.person).toBeNull()
  })
})

describe('the credit line of a file on a person page', () => {
  const by = (person_id: string, role_type: string, display_name: string) => ({ person_id, role_type, display_name })
  const babbage = by('P2', 'Author', 'Babbage, Jr., Charles')
  const credit = (linked_people: unknown, work: Record<string, unknown> = {}) => {
    const person = personDetailFromRow({ ...ada, works: [{ id: 'W1', title: 'Notes', linked_people, ...work }] })
    return personWorkCredit(person!.works[0]!, person!.id)
  }

  it('leaves the person out by identity and names the other authors', () => {
    expect(credit([by('P1', 'Author', 'Lovelace, Ada')])).toBe('')
    expect(credit([by('P1', 'Author', 'A. A. L.'), babbage])).toBe('with Babbage, Jr., Charles')
    expect(credit([babbage, by('P1', 'Author', 'Ada Lovelace'), by('P3', 'Author', 'Ada Lovelace'), by('P4', 'Editor', 'Mary Somerville')]))
      .toBe('with Babbage, Jr., Charles and Ada Lovelace')
    expect(credit([by('P1', 'Editor', 'Ada Lovelace'), by('P1', 'Author', 'Ada Lovelace')])).toBe('')
    expect(credit([by('P1', 'Author', 'Ada Lovelace')], { author_text: 'Menabrea, Luigi; Lovelace, Ada' })).toBe('with Luigi Menabrea')
  })

  it('takes the people interviewed for the authors when there is no author', () => {
    const horvat = by('P1', 'Interviewee', 'Marija Horvat')
    expect(credit([horvat, by('P2', 'Interviewer', 'Jana Novak')])).toBe('')
    expect(credit([horvat, by('P2', 'Interviewee', 'Ivo Horvat')])).toBe('with Ivo Horvat')
    expect(credit([horvat, babbage], { linked_authors: 'Babbage, Jr., Charles' })).toBe('Author: Babbage, Jr., Charles')
  })

  it('names the person interviewed without the word Author on the page of the interviewer', () => {
    expect(credit([by('P1', 'Interviewer', 'Ada Lovelace'), by('P2', 'Interviewee', 'Marija Horvat')],
      { linked_authors: 'Marija Horvat', doc_type: 'interview' })).toBe('Marija Horvat')
  })

  it('keeps the author line when the person has another role', () => {
    expect(credit([by('P1', 'Translator', 'Ada Lovelace'), babbage], { linked_authors: 'Babbage, Jr., Charles' })).toBe('Author: Babbage, Jr., Charles')
    expect(credit([by('P1', 'Editor', 'Ada Lovelace')], { author_text: 'Luigi Menabrea' })).toBe('Author: Luigi Menabrea')
    expect(credit([by('P1', 'Editor', 'Ada Lovelace')], { primary_editor: 'Ada Lovelace' })).toBe('')
    expect(credit([by('P2', 'Editor', 'Richard Taylor'), by('P1', 'Editor', 'Ada Lovelace')], { primary_editor: 'Richard Taylor' })).toBe('Editor: Richard Taylor')
    expect(credit([by('P1', 'Reviewer', 'Ada Lovelace')], { primary_editor: 'Richard Taylor' })).toBe('Editor: Richard Taylor')
  })
})
