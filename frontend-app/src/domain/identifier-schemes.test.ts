import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import cases from '../../../tests/fixtures/identifiers.json'
import { t } from '../i18n'
import { SCHEMES } from './generated/identifier-schemes'
import { address, normalize, recognize, SERVICE_NAMES, servicesFor, type SchemeKey, type ServiceKey } from './identifier-schemes'

const digits = (length: number) =>
  fc.array(fc.integer({ min: 0, max: 9 }), { minLength: length, maxLength: length }).map(all => all.join(''))
const withCheckDigit = (service: SchemeKey, body: string) =>
  [...'0123456789X'].map(last => normalize(service, body + last)).find(number => number !== null)!
const title = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 254 }).filter(text => !/[#<>[\]{}|_\s]/.test(text))
const special: Partial<Record<SchemeKey, fc.Arbitrary<string>>> = {
  doi: fc.tuple(fc.integer({ min: 1000, max: 99999999 }), title).map(([prefix, name]) => `10.${prefix}/${name}`),
  wikipedia: fc.tuple(fc.constantFrom('en', 'de', 'simple', 'zh-min-nan'), title.filter(text => !/(?:^|\/)\.\.?(?:\/|$)/.test(text))).map(([language, name]) => `${language}:${name}`),
  orcid: digits(15).map(body => withCheckDigit('orcid', body)),
  isni: digits(15).map(body => withCheckDigit('isni', body)),
  isbn: digits(9).map(body => withCheckDigit('isbn', `978${body}`)),
  iep: fc.stringMatching(/^[a-z0-9]{3,20}(?:-[a-z0-9]{1,20}){0,3}$/),
}

describe('the cases of both sides', () => {
  it.each(cases.known)('reads $service $number', ({ service, number, address: page, alone, asked }) => {
    const key = service as SchemeKey
    expect(address(key, number)).toBe(page)
    expect(new URL(page).href).toBe(page)
    for (const text of [...alone, page]) {
      expect(recognize(text), text).toEqual({ service, number })
      expect(normalize(key, text), text).toBe(number)
    }
    for (const text of [...asked, number]) expect(normalize(key, text), text).toBe(number)
    for (const text of asked) expect(recognize(text), text).not.toEqual({ service, number })
  })

  it.each(cases.nothing)('finds no service in %j', text => expect(recognize(text)).toBeNull())

  it.each(cases.wrong as [ServiceKey, string][])('refuses for %s: %j', (service, text) => {
    expect(normalize(service, text)).toBeNull()
    expect(address(service, text)).toBeNull()
  })

  it.each(cases.web as [string, string | null][])('reads the web address %j', (text, kept) => {
    expect(normalize('web', text)).toBe(kept)
    expect(address('web', text)).toBe(kept)
  })

  it('keeps no web address whose host a browser refuses', () => {
    for (let code = 0; code < 128; code += 1) {
      const text = `https://exa${String.fromCharCode(code)}mple.org/`
      if (normalize('web', text)) expect(URL.canParse(text), text).toBe(true)
    }
  })
})

describe('the rules', () => {
  it.each(SCHEMES)('finds a number of $key again in its own address', async ({ key, pattern }) => {
    await fc.assert(fc.property(special[key] ?? fc.stringMatching(new RegExp(`^(?:${pattern})$`)), number => {
      const spelled = normalize(key, number)!
      if (spelled === null && encodeURIComponent(number).length > 2000) return
      expect(normalize(key, spelled)).toBe(spelled)
      expect(recognize(new URL(address(key, spelled)!).href)).toEqual({ service: key, number: spelled })
    }))
  })

  it('finds one wrong digit and a swap of neighbours', async () => {
    await fc.assert(fc.property(digits(15), fc.integer({ min: 0, max: 15 }), fc.integer({ min: 1, max: 9 }), (body, at, by) => {
      const right = withCheckDigit('isni', body)
      const signs = at === 15 ? '0123456789X' : '0123456789'
      const wrong = right.slice(0, at) + signs[(signs.indexOf(right[at]!) + by) % signs.length] + right.slice(at + 1)
      expect(normalize('orcid', wrong)).toBeNull()
      const swapped = at ? right.slice(0, at - 1) + right[at] + right[at - 1] + right.slice(at + 1) : right
      if (swapped !== right) expect(normalize('orcid', swapped)).toBeNull()
    }))
  })

  it('answers any text', async () => {
    await fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 80 }), text => {
      const found = recognize(text)
      if (found) expect(normalize(found.service, found.number)).toBe(found.number)
    }))
  })

  it('answers a very long text at once', () => {
    const begin = performance.now()
    expect(recognize(`https://orcid.org/${'0'.repeat(1_000_000)}`)).toBeNull()
    expect(performance.now() - begin).toBeLessThan(50)
  })

  it('names each service and says what it is for', () => {
    expect(servicesFor('file').map(key => t(SERVICE_NAMES[key]))).toEqual(['DOI', 'arXiv', 'ISBN'])
    expect(servicesFor('person').map(key => t(SERVICE_NAMES[key]))).toEqual([
      'Wikipedia', 'Wikidata', 'Stanford Encyclopedia of Philosophy', 'Internet Encyclopedia of Philosophy', 'PhilPeople',
      'ORCID', 'ISNI', 'OpenAlex', 'Semantic Scholar', 'Google Scholar', 'VIAF', 'Library of Congress', 'Web page',
    ])
  })
})
