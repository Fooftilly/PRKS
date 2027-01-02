import { describe, expect, it } from 'vitest'
import { ageAt, buildTimeline, lanesOf, lifetimeOf, sortTimeline, yearsOf } from './model'
import { dateYearText, isAfter, readYear, yearsBetween, yearStep, yearText } from './years'

const person = (id: string, birth_date = '', death_date = '') => ({ id, first_name: id, last_name: '', birth_date, death_date })
const work = (id: string, year: string, credits: [string, string][] = [], more = {}) => ({
  id, title: id, year, linked_people: credits.map(([person_id, role_type]) => ({ person_id, role_type })), ...more,
})
const one = (birth: string, death: string, ...years: string[]) =>
  buildTimeline({ people: ['a'] }, [person('a', birth, death)], years.map((year, index) => work(`w${index}`, year, [['a', 'Author']])))[0]!

describe('two dates', () => {
  const after = (date: string, than: string) => isAfter(readYear(date)!, readYear(than)!)

  it('of two calendars are compared by their days', () => {
    expect(after('20 February 1950 (old style)', '1950-03-01')).toBe(true)
    expect(after('1950-03-01', '20 February 1950 (old style)')).toBe(false)
    expect(after('1950-02-25', '20 February 1950 (old style)')).toBe(false)
    expect(yearsBetween(readYear('1900-03-03')!, readYear('20 February 1950 (old style)')!)).toEqual({ years: 50, exact: true })
    expect(yearsBetween(readYear('20 February 1900 (old style)')!, readYear('1950-03-03')!)).toEqual({ years: 49, exact: true })
    expect(yearsBetween(readYear('25 December 1650 (old style)')!, readYear('1700-01-04')!)).toEqual({ years: 49, exact: true })
  })

  it('are after each other only when each possible day is', () => {
    expect([after('1951', '1950-03-01'), after('1950', '1950-03-01'), after('1950-05', '1950-03-01'), after('1950-03', '1950-03-01')]).toEqual([true, false, true, false])
    expect([after('950-01-05', '950-01-04'), after('5-1-5', '5-1-4'), after('5-1-4', '5-1-5')]).toEqual([true, true, false])
  })
})

describe('readYear', () => {
  it.each([
    ['1974', 1974, false], ['1937-07-04', 1937, false], ['-428', -427, false], ['-384-03-15', -383, false],
    ['399 BCE', -398, false], ['400-350 BC', -399, false], ['950 CE', 950, false], ['1998-99', 1998, false],
    ['1739–1740', 1739, false], ['2020-05', 2020, false], ['c. 1844', 1844, true], ['ca. 350 BC', -349, true],
    ['around 1844', 1844, true], ['1844?', 1844, true], ['1844~', 1844, true], ['12 May 1844', 1844, false], ['May 1844', 1844, false],
    ['early 1844', 1844, false], ['1 May - 3 June 1844', 1844, false],
  ])('reads %s', (value, year, uncertain) => {
    expect(readYear(value)).toMatchObject({ year, uncertain })
  })

  it.each(['', '0', '19th century', 'late period', 'spring 1900', '1844 or later', 'since 1844', 'before 1844', 'between 1840 and 1844', '1840s', 'early 19th century'])('names no year for "%s"', (value) => {
    expect(readYear(value)).toBeNull()
  })

  it.each([
    ['1950-02-31', null], ['1950-13-01', null], ['1950-01-00', null], ['1950-00-10', null], ['1900-02-29', null],
    ['2000-02-29', [2, 29]], ['12 May 1844', [5, 12]], ['May 1844', null], ['1500-02-29', [2, 29]], ['1950-12-31', [12, 31]],
  ])('knows the day of %s only when the calendar has it', (value, day) => {
    expect(readYear(value)).toMatchObject({ year: Number(/\d{4}/.exec(value)![0]), day })
  })

  it('writes years before our era with their era', () => {
    expect(yearText(readYear('-428')!.year)).toBe('428 BC')
    expect(dateYearText(readYear('1844?')!)).toBe('around 1844')
  })
})

describe('buildTimeline', () => {
  it('gives a person all files that credit them, without the files that only mention them', () => {
    const [row] = buildTimeline({ people: ['a'] }, [person('a', '1900')], [
      work('late', '1950', [['a', 'Author']]), work('early', '1930', [['a', 'Editor'], ['b', 'Author']]),
      work('about', '1990', [['a', 'Mentioned']]), work('undated', 'late period', [['a', 'Author']]),
    ])
    expect(row!.marks.map((mark) => mark.workId)).toEqual(['early', 'late', 'undated'])
    expect(row!.marks[0]!.roles).toEqual(['Editor'])
    expect(row!.marks[2]).toMatchObject({ date: null, dateText: 'late period' })
  })

  it('brings in the people of a file, with only the files that it names', () => {
    const rows = buildTimeline({ people: ['a'], works: ['w', 'alone'] }, [person('a'), person('b'), person('c')], [
      work('w', '1950', [['b', 'Author']]), work('other', '1960', [['b', 'Author'], ['a', 'Author']]), work('alone', '1970'),
    ])
    expect(rows.map((row) => [row.personId, row.marks.map((mark) => mark.workId)])).toEqual([['a', ['other']], ['b', ['w']], ['', ['alone']]])
  })

  it('keeps the file of a person that the list of people does not have', () => {
    const file = { id: 'w', title: 'w', year: '1950', linked_people: [{ person_id: 'new', role_type: 'Author', first_name: 'Ana', last_name: 'Lee' }] }
    const [row] = buildTimeline({ people: ['gone'], works: ['w'] }, [person('a')], [file])
    expect(row).toMatchObject({ personId: 'new', name: 'Ana Lee', birth: null })
    expect(row!.marks.map((mark) => mark.workId)).toEqual(['w'])
  })

  it('knows an entry without a file', () => {
    const [row] = buildTimeline({ people: ['a'] }, [person('a')], [
      work('entry', '1', [['a', 'Author']]), work('paper', '2', [['a', 'Author']], { copy_kind: 'paper' }),
      work('pdf', '3', [['a', 'Author']], { file_path: '/api/assets/x/content' }),
    ])
    expect(row!.marks.map((mark) => mark.stored)).toEqual([false, false, true])
  })
})

describe('a lifetime', () => {
  it('ends at the death', () => {
    expect(lifetimeOf(one('1596', '1650', '1641'), 2026, 10)).toEqual({ from: 1596, to: 1650, softStart: false, softEnd: false })
  })

  it('fades out after the last file without a death, and never after this year', () => {
    expect(lifetimeOf(one('1937', '', '1974'), 2026, 10)).toMatchObject({ to: 1984, softEnd: true })
    expect(lifetimeOf(one('1966', '', '2024'), 2026, 10)).toMatchObject({ to: 2026, softEnd: true })
    expect(lifetimeOf(one('1966', '', '2030'), 2026, 10)).toMatchObject({ to: 2026 })
    expect(lifetimeOf(one('2028', ''), 2026, 10)).toMatchObject({ from: 2028, to: 2028 })
    expect(yearsOf([one('1966', '', '2030')], 2026)!.to).toBeGreaterThan(2030)
  })

  it('has soft ends for uncertain dates, and no bar without a birth', () => {
    expect(lifetimeOf(one('c. 1844', '1900?'), 2026, 10)).toMatchObject({ softStart: true, softEnd: true })
    expect(lifetimeOf(one('', '1900', '1890'), 2026, 10)).toBeNull()
  })
})

describe('ageAt', () => {
  it.each([
    ['1966', '', '1995', { kind: 'age', years: 29, exact: false }],
    ['1966-04-20', '', '1995-04-19', { kind: 'age', years: 28, exact: true }],
    ['-428', '-348', '375 BC', { kind: 'age', years: 53, exact: false }],
    ['-10', '', '10', { kind: 'age', years: 19, exact: false }],
    ['1942', '2024', '2025', { kind: 'after-death' }],
    ['1900-01-01', '1950-02-01', '1950-03-01', { kind: 'after-death' }],
    ['1900-01-01', '25 December 1950 (old style)', '1951-01-01', { kind: 'age', years: 51, exact: true }],
    ['1900-01-01', '25 December 1950 (old style)', '1951', null],
    ['1900-01-01', '1950-02-01', '1950-02-01', { kind: 'age', years: 50, exact: true }],
    ['1900-01-01', '1950-02-01', '1950', { kind: 'age', years: 50, exact: false }],
    ['1900-01-01', '1950', '1950-03-01', { kind: 'age', years: 50, exact: true }],
    ['1900', '1950', '1951?', null],
    ['1900', '1950', 'c. 1951', null],
    ['1900', '1950?', '1951', null],
    ['1900', '1950', '1949?', { kind: 'age', years: 49, exact: false }],
    ['1900-03-01', '', '1950-02-31', { kind: 'age', years: 50, exact: false }],
    ['1942', '', '1940', null],
    ['', '', '1940', null],
  ])('born %s, died %s, file %s', (birth, death, year, expected) => {
    const row = one(birth, death, year)
    expect(ageAt(row, row.marks[0]!)).toEqual(expected)
  })

  it('takes the exact day of a file only when it agrees with its year', () => {
    const rowOf = (published_date: string) => buildTimeline({ people: ['a'] }, [person('a', '1966-04-20')],
      [work('w', '1995', [['a', 'Author']], { published_date })])[0]!
    expect(ageAt(rowOf('1995-04-19'), rowOf('1995-04-19').marks[0]!)).toMatchObject({ years: 28, exact: true })
    expect(ageAt(rowOf('2001-01-01'), rowOf('2001-01-01').marks[0]!)).toMatchObject({ years: 29, exact: false })
  })

  it('keeps the doubt of the Year field beside an exact day', () => {
    const row = buildTimeline({ people: ['a'] }, [person('a', '1966-04-20')],
      [work('w', '1995?', [['a', 'Author']], { published_date: '1995-04-19' })])[0]!
    expect(row.marks[0]!.date).toMatchObject({ year: 1995, uncertain: true })
    expect(ageAt(row, row.marks[0]!)).toMatchObject({ exact: false })
  })
})

describe('the line', () => {
  it('sorts by birth, by first file and by name, with unknown years last', () => {
    const rows = buildTimeline({ people: ['a', 'b', 'c'], works: ['x'] }, [person('c', '1900'), person('a'), person('b', '1800')],
      [work('1', '1920', [['c', 'Author']]), work('2', '1950', [['b', 'Author']]), work('x', '1700')])
    const order = (sort: Parameters<typeof sortTimeline>[1]) => sortTimeline(rows, sort).map((row) => row.personId)
    expect(order('birth')).toEqual(['b', 'c', 'a', ''])
    expect(order('first-file')).toEqual(['c', 'b', 'a', ''])
    expect(order('name')).toEqual(['a', 'b', 'c', ''])
  })

  it('goes from the first to the last year with some room', () => {
    expect(yearsOf([one('1900', '2000')], 2026)).toMatchObject({ from: 1896, to: 2004 })
    expect(yearsOf([one('', '')], 2026)).toBeNull()
  })

  it('holds the whole bar of a person without a date of death', () => {
    for (const row of [one('1900', ''), one('1937', '', '1974')]) {
      const { to, tail } = yearsOf([row], 2026)!
      expect(to).toBeGreaterThan(lifetimeOf(row, 2026, tail)!.to)
    }
  })

  it('puts marks that would cover each other below each other', () => {
    expect(lanesOf([0, 5, 9, 14, 40], 10)).toEqual([0, 1, 2, 0, 0])
  })

  it('has steps of 1, 2 and 5', () => {
    expect([0.2, 1.5, 3, 11, 60, 726].map(yearStep)).toEqual([1, 2, 5, 20, 100, 1000])
  })
})
