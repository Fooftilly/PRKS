/** Tables in a text file: CSV and its relatives. Nothing here writes. */
import { decodeText } from '../text-file/decode'

export interface Table {
  readonly header: string[]
  /** A row can end before the last column. */
  readonly rows: string[][]
  readonly separator: Separator
  readonly encoding: string
}

export type Separator = ',' | ';' | '\t' | '|'
const SEPARATORS: readonly Separator[] = [',', ';', '\t', '|']

/** What fits in the memory of a browser that shows it. A file with short lines has many more fields than bytes suggest. */
export const MOST = { rows: 200_000, columns: 1000, cells: 2_000_000 }

/** Has more rows, columns or cells than PRKS shows. */
export class TableTooLarge extends Error {}

/** The fields of each line. Throws `TableTooLarge` as soon as there are too many. A field in quotes can hold the separator, line breaks and doubled quotes. */
export function parseRows(text: string, separator: Separator, most = Infinity): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cells = 0
  let at = 0
  const endRow = () => {
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
    // The first row has the names.
    if (rows.length > MOST.rows + 1) throw new TableTooLarge()
  }
  while (at <= text.length && rows.length < most) {
    let field = ''
    if (text[at] === '"') {
      at += 1
      for (;;) {
        const quote = text.indexOf('"', at)
        if (quote < 0) {
          field += text.slice(at)
          at = text.length
          break
        }
        field += text.slice(at, quote)
        at = quote + 1
        if (text[at] !== '"') break
        field += '"'
        at += 1
      }
    }
    let end = at
    while (end < text.length && text[end] !== separator && text[end] !== '\n' && text[end] !== '\r') end += 1
    field += text.slice(at, end)
    row.push(field)
    cells += 1
    if (row.length > MOST.columns || cells > MOST.cells) throw new TableTooLarge()
    at = end + 1
    if (text[end] === separator) continue
    if (text[end] === '\r' && text[at] === '\n') at += 1
    endRow()
    if (end >= text.length) break
  }
  return rows
}

/** The one that cuts the first lines into the same number of fields, and into the most. */
function separatorOf(text: string): Separator {
  let best: Separator = ','
  let most = 0
  for (const separator of SEPARATORS) {
    let rows: string[][]
    try {
      rows = parseRows(text.slice(0, 200_000), separator, 50)
    } catch {
      // Too many fields for a table: a text with many of these signs, or the whole read says so.
      continue
    }
    const wide = rows[0]?.length ?? 0
    const same = rows.filter((row) => row.length === wide).length / (rows.length || 1)
    const score = wide > 1 ? same * 100 + Math.min(wide, 50) / 50 : 0
    if (score > most) [best, most] = [separator, score]
  }
  return best
}

/** Null: the file has no row. */
export function readTable(bytes: Uint8Array): Table | null {
  const { text: whole, encoding } = decodeText(bytes)
  // Excel can name the separator in a line of its own.
  const named = /^sep=([,;\t|])\r?\n/i.exec(whole)
  const text = named ? whole.slice(named[0].length) : whole
  const separator = named ? named[1] as Separator : separatorOf(text)
  const [first, ...rows] = parseRows(text, separator)
  if (!first) return null
  const width = rows.reduce((most, row) => Math.max(most, row.length), first.length)
  return { header: Array.from({ length: width }, (_, column) => first[column]?.trim() ?? ''), rows, separator, encoding }
}

/** What a column is sorted by. */
export type ColumnKind = 'number' | 'date' | 'text'

const NUMBER = /^[-+−]?(?:\d+|\d{1,3}(?:[ \u00a0\u202f.,']\d{3})+)(?:[.,]\d+)?\s?%?$/
const DATE = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})\.?$/

/** Reads only the cells that the rows have: a wide header can stand above many short rows. */
export function columnKinds(rows: readonly string[][], width: number): ColumnKind[] {
  const kinds: (ColumnKind | undefined)[] = Array.from({ length: width })
  for (const row of rows) {
    for (const [column, cell] of row.entries()) {
      const value = cell.trim()
      if (!value || kinds[column] === 'text') continue
      const kind = DATE.test(value) ? 'date' : NUMBER.test(value) ? 'number' : 'text'
      kinds[column] = (kinds[column] ?? kind) === kind ? kind : 'text'
    }
  }
  return kinds.map((kind) => kind ?? 'text')
}

/** Whether a comma stands before the decimals. It can also stand between thousands: 1,234. */
function commaIsDecimal(rows: readonly string[][], column: number): boolean {
  for (const row of rows) {
    const value = row[column] ?? ''
    if (/,\d*\./.test(value) || /,.*,/.test(value)) return false
    // Nothing but a 0, or more than three digits, stands before a comma between thousands.
    if (/^\D*(?:0|\d{4,}),\d/.test(value)) return true
    if (/\.\d*,/.test(value) || /,(?!\d{3}(?!\d))/.test(value) || /\..*\./.test(value)) return true
  }
  return false
}

function numberIn(value: string, comma: boolean): number {
  const digits = value.trim().replace(/[%\s']/g, '').replace('−', '-')
  return Number(comma ? digits.replace(/\./g, '').replace(',', '.') : digits.replace(/,/g, ''))
}

/** The rows in another order; an empty value stands last in both. The order of equal rows stays. */
export function sortRows(rows: readonly string[][], column: number, down: boolean, kind: ColumnKind, compare: (one: string, other: string) => number): string[][] {
  const comma = kind === 'number' && commaIsDecimal(rows, column)
  const keyOf = (value: string): number | string => {
    if (kind === 'number') return numberIn(value, comma)
    if (kind === 'text') return value
    const [, day, month, year] = DATE.exec(value.trim())!
    return Number(year) * 10_000 + Number(month) * 100 + Number(day)
  }
  const filled = rows.filter((row) => row[column]?.trim()).map((row) => ({ row, key: keyOf(row[column]!) }))
  const sign = down ? -1 : 1
  filled.sort((one, other) => sign * (typeof one.key === 'number' ? one.key - (other.key as number) : compare(one.key, other.key as string)))
  return [...filled.map(({ row }) => row), ...rows.filter((row) => !row[column]?.trim())]
}
