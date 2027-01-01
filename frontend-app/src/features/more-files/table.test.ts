import { expect, it } from 'vitest'
import { decodeText } from '../text-file/decode'
import { columnKinds, MOST, parseRows, readTable, sortRows, TableTooLarge } from './table'

const utf8 = (text: string) => new TextEncoder().encode(text)
const bytes = (text: string, high: Record<string, number>) => Uint8Array.from([...text].map((sign) => high[sign] ?? sign.charCodeAt(0)))
const compare = new Intl.Collator('en', { numeric: true }).compare
const sorted = (values: string[], down = false) => {
  const rows = values.map((value) => [value])
  return sortRows(rows, 0, down, columnKinds(rows, 1)[0]!, compare).map(([value]) => value)
}

it.each([
  ['a,b\n1,2\n', ','],
  ['a;b\n1,5;2,5\n3,5;4,5\n', ';'],
  ['a\tb\n1, 2\t3\n', '\t'],
  ['a|b\n1|2\n', '|'],
  ['sep=;\na,b;c\n', ';'],
  ['one\ntwo\n', ','],
])('finds the separator of %j', (text, separator) => {
  expect(readTable(utf8(text))!.separator).toBe(separator)
})

it('reads fields in quotes, short rows and all line ends', () => {
  expect(parseRows('a,"b, ""c""\nd"\r\n\r\ne\rf,', ',')).toEqual([['a', 'b, "c"\nd'], ['e'], ['f', '']])
  expect(parseRows('a,"not closed', ',')).toEqual([['a', 'not closed']])
  expect(readTable(utf8('\ufeffa,b\n1\n1,2,3\n'))).toMatchObject({ header: ['a', 'b', ''], rows: [['1'], ['1', '2', '3']] })
  expect(readTable(utf8('\n\n'))).toBeNull()
})

it.each([
  ['rows', 'a\n'.repeat(MOST.rows + 2), 'a\n'.repeat(MOST.rows + 1)],
  ['columns', ','.repeat(MOST.columns), ','.repeat(MOST.columns - 1)],
  ['cells', `${','.repeat(999)}\n`.repeat(MOST.cells / 1000 + 1), `${','.repeat(999)}\n`.repeat(MOST.cells / 1000 - 1)],
])('stops at too many %s', (_what, over, under) => {
  expect(() => parseRows(over, ',')).toThrow(TableTooLarge)
  expect(parseRows(under, ',').length).toBeGreaterThan(0)
})

it('finds the separator beside a field with many commas', () => {
  expect(readTable(utf8(`a\tb\n${'x,'.repeat(MOST.columns)}\ty\n`))!.separator).toBe('\t')
})

it('says that a file is too large when no separator fits', () => {
  expect(() => readTable(utf8(','.repeat(MOST.columns)))).toThrow(TableTooLarge)
})

it.each([
  ['utf-8', utf8('Đurđa')],
  ['windows-1250', bytes('Đurđa Šibenik Žarko Kovač', { Đ: 0xd0, đ: 0xf0, Š: 0x8a, Ž: 0x8e, č: 0xe8 })],
  ['windows-1252', bytes('Señor à la mode, forêt', { ñ: 0xf1, à: 0xe0, ê: 0xea })],
  ['windows-1251', bytes('Нови Сад', { Н: 0xcd, о: 0xee, в: 0xe2, и: 0xe8, С: 0xd1, а: 0xe0, д: 0xe4 })],
  ['utf-16le', Uint8Array.from([...'a,b\nc,d'].flatMap((sign) => [sign.charCodeAt(0), 0]))],
  ['utf-16be', Uint8Array.from([0xfe, 0xff, ...[...'Đa'].flatMap((sign) => [sign.charCodeAt(0) >> 8, sign.charCodeAt(0) & 255])])],
])('knows %s', (encoding, content) => {
  const read = decodeText(content)
  expect(read.encoding).toBe(encoding)
  expect(read.text).not.toContain('\ufffd')
})

it('takes a comma after a 0 or after four digits as that of the decimals', () => {
  expect(sorted(['0,125', '1', '0,500', '2'])).toEqual(['0,125', '0,500', '1', '2'])
  expect(sorted(['3000', '-1234,567', '2000', '1234,567'])).toEqual(['-1234,567', '1234,567', '2000', '3000'])
  expect(sorted(['1,234', '999', '20,000'])).toEqual(['999', '1,234', '20,000'])
})

it('sorts numbers, dates and words as what they are, with the empty ones last', () => {
  expect(sorted(['10', '9', '', '-1'])).toEqual(['-1', '9', '10', ''])
  expect(sorted(['10', '9', '', '-1'], true)).toEqual(['10', '9', '-1', ''])
  expect(sorted(['1.234,5', '99,5', '1.000'])).toEqual(['99,5', '1.000', '1.234,5'])
  expect(sorted(['1,234.5', '99.5', '1,000'])).toEqual(['99.5', '1,000', '1,234.5'])
  expect(sorted(['2.1.1880.', '1. 12. 1879'])).toEqual(['1. 12. 1879', '2.1.1880.'])
  expect(sorted(['ship 10', 'Ship 9', 'šibenik', 'salt'])).toEqual(['salt', 'Ship 9', 'ship 10', 'šibenik'])
})

it('reads a wide header above short rows without the cells that are not there', () => {
  const table = readTable(utf8(`${','.repeat(999)}\n${'1\n'.repeat(10_000)}`))!
  expect([table.header.length, table.rows.length, table.rows[0]]).toEqual([1000, 10_000, ['1']])
  expect([columnKinds(table.rows, 1000)[999], sortRows(table.rows, 999, true, 'text', compare)]).toEqual(['text', table.rows])
})

it('looks only at the cells that the rows have for what a column is sorted by', () => {
  let read = 0
  const rows = Array.from({ length: 500 }, () => new Proxy(['7'], { get: (row, key, own) => { read += 1; return Reflect.get(row, key, own) as unknown } }))
  expect(columnKinds(rows, 1000).slice(0, 2)).toEqual(['number', 'text'])
  expect(read).toBeLessThan(5000)
})

it('reads and sorts 10,000 rows', () => {
  const table = readTable(utf8(`id;ship\n${Array.from({ length: 10_000 }, (_, at) => `${10_000 - at};Neptun ${at}`).join('\n')}`))!
  expect(table.rows).toHaveLength(10_000)
  expect(sortRows(table.rows, 0, false, columnKinds(table.rows, 2)[0]!, compare)[0]).toEqual(['1', 'Neptun 9999'])
})
