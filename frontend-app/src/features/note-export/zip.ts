export interface ZipEntry {
  readonly name: string
  readonly data: string | Uint8Array<ArrayBuffer>
}

const TABLE = Uint32Array.from({ length: 256 }, (_, at) => {
  let value = at
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value
})

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of bytes) value = TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

/** 1 January 1980, the first day a ZIP can name: two saves of one note are the same file. */
const DATE = 0x0021
const UTF8_NAMES = 0x0800

/** A ZIP file whose entries are stored without compression, in the given order. */
export function zip(entries: readonly ZipEntry[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const files = entries.map(({ name, data }) => {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data
    return { name: encoder.encode(name), bytes, crc: crc32(bytes), offset: 0 }
  })
  const directory = files.reduce((sum, file) => sum + 46 + file.name.length, 0)
  const size = files.reduce((sum, file) => sum + 30 + file.name.length + file.bytes.length, 0)
  const out = new Uint8Array(size + directory + 22)
  const view = new DataView(out.buffer)
  let at = 0
  const u16 = (...values: number[]) => { for (const value of values) { view.setUint16(at, value, true); at += 2 } }
  const u32 = (...values: number[]) => { for (const value of values) { view.setUint32(at, value, true); at += 4 } }
  const put = (bytes: Uint8Array) => { out.set(bytes, at); at += bytes.length }
  const facts = (file: (typeof files)[number]) => {
    u16(20, UTF8_NAMES, 0, 0, DATE)
    u32(file.crc, file.bytes.length, file.bytes.length)
    u16(file.name.length, 0)
  }
  for (const file of files) {
    file.offset = at
    u32(0x04034b50)
    facts(file)
    put(file.name)
    put(file.bytes)
  }
  for (const file of files) {
    u32(0x02014b50)
    u16(20)
    facts(file)
    u16(0, 0, 0)
    u32(0, file.offset)
    put(file.name)
  }
  u32(0x06054b50)
  u16(0, 0, files.length, files.length)
  u32(directory, size)
  u16(0)
  return out
}
