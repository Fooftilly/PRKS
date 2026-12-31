import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import cases from '../../../tests/fixtures/dates.json'
import {
  certainlyIn, compareDates, dateFromEdtf, dateOfWork, isoDay, isoYear, possiblyIn, readDate, type Calendar,
} from './dates'

const digits = (year: number) => `${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}`
const two = (value: number) => String(value).padStart(2, '0')
const year = fc.integer({ min: -9999, max: 9999 })
const month = fc.integer({ min: 1, max: 12 })
const day = fc.integer({ min: 1, max: 28 })
const calendar = fc.constantFrom<Calendar[]>('gregorian', 'julian')
const plain = fc.oneof(
  year.map(digits),
  fc.tuple(year, month).map(([y, m]) => `${digits(y)}-${two(m)}`),
  fc.tuple(year, month, day).map(([y, m, d]) => `${digits(y)}-${two(m)}-${two(d)}`),
  fc.integer({ min: 1, max: 999 }).map(decade => `${String(decade).padStart(3, '0')}X`),
  fc.tuple(fc.constantFrom('', '-'), fc.integer({ min: 0, max: 99 })).map(([sign, century]) => `${sign}${two(century)}XX`),
)
const signed = fc.tuple(plain, fc.constantFrom('', '~', '?', '%')).map(([value, sign]) => value + sign)
const value = fc.oneof(
  signed,
  fc.tuple(signed, signed).map(([start, end]) => `${start}/${end}`),
  fc.tuple(signed, signed).map(([start, end]) => `[${start}..${end}]`),
  signed.chain(one => fc.constantFrom(`../${one}`, `${one}/..`, `[..${one}]`, `[${one}..]`)),
)

describe('the cases of both sides', () => {
  it.each(cases.dates)('reads $text', expected => {
    const date = readDate(expected.text)
    if (expected.edtf === null) return expect(date).toBeNull()
    expect(date && {
      text: expected.text,
      edtf: date.edtf,
      words: date.words,
      first: date.first === null ? null : isoDay(date.first),
      last: date.last === null ? null : isoDay(date.last),
      ...(date.calendar === 'julian' ? { calendar: 'julian' } : {}),
    }).toEqual(expected)
  })

  it.each(cases.works)('reads the year $year and the date $published of a file', ({ year, published, edtf }) =>
    expect(dateOfWork(year, published)?.edtf ?? null).toBe(edtf))

  it('has no year 0 before Christ', () => expect([isoYear(428, true), isoYear(1, true), isoYear(1, false)]).toEqual([-427, 0, 1]))
})

describe('the rules', () => {
  it('reads its own words and values again, with the first day not after the last', async () => {
    await fc.assert(fc.property(value, calendar, (edtf, calendar) => {
      const date = dateFromEdtf(edtf, calendar)
      if (!date) return
      expect(readDate(date.words)).toEqual(date)
      expect(date.edtf).toBe(edtf)
      if (date.first !== null && date.last !== null) expect(date.first).toBeLessThanOrEqual(date.last)
    }), { numRuns: 500 })
  })

  it('counts days as the common calendar does', async () => {
    await fc.assert(fc.property(fc.date({ min: new Date('0001-01-01'), max: new Date('9999-12-31'), noInvalidDate: true }), at => {
      const iso = at.toISOString().slice(0, 10)
      const days = Math.floor(at.getTime() / 86_400_000)
      expect(readDate(iso)).toMatchObject({ first: days, last: days })
      expect(isoDay(days)).toBe(iso)
    }))
  })

  it('answers any text', async () => {
    await fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 100 }), text => {
      const date = readDate(text)
      if (date) expect(dateFromEdtf(date.edtf, date.calendar)).toEqual(date)
    }))
  })

  it('refuses a long text by its length', () => expect(readDate('1844 '.repeat(2000))).toBeNull())

  it.each(['around 1844', '-0000', '184x', '-042X', '[..18XX]', '2020-02-30', ' 1844'])('has no stored value %j', text =>
    expect(dateFromEdtf(text)).toBeNull())
})

describe('order and periods', () => {
  it('sorts by the days, and what has no date last', () => {
    const order = ['5th century BC', '428 BC', 'before 1 AD', '79 AD', 'around 1844', '1840s', '1 January 1844', '1844', 'after 1844', 'unknown']
    expect([...order].reverse().sort((one, other) => compareDates(readDate(one), readDate(other)))).toEqual(order)
  })

  it.each([
    ['1850', true, true], ['1848', true, true], ['1852', true, true], ['1850?', true, false], ['circa 1850', true, false],
    ['before 1851', true, false], ['before 1848', false, false], ['after 1852', false, false], ['after 1851', true, false],
  ])('knows if %s is in 1848 to 1852', (text, possibly, certainly) => {
    const [first, last] = [readDate('1848')!.first!, readDate('1852')!.last!]
    expect([possiblyIn(readDate(text)!, first, last), certainlyIn(readDate(text)!, first, last)]).toEqual([possibly, certainly])
  })
})
