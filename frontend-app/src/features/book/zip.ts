import { crc32 } from '../../domain/crc32'

/** Reads single entries of a ZIP archive that stays in a Blob: a book of 200 MB does not go into memory whole. */

export type BookFault = 'damaged' | 'protected'

export class BookProblem extends Error {
  constructor(readonly fault: BookFault) {
    super(fault)
  }
}

interface Entry {
  readonly method: number
  readonly packed: number
  readonly size: number
  readonly crc: number
  readonly at: number
}

const MOST_ENTRIES = 50_000
/** Bytes of the list of entries, which is read whole. */
const MOST_LIST = 16 * 1024 * 1024
/** The longest comment that can stand after the last record of an archive, and the record. */
const TAIL = 65_557
const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50
const LAST = 0x06054b50
const LOCAL_SIZE = 30
const CENTRAL_SIZE = 46

const view = async (blob: Blob) => new DataView(await blob.arrayBuffer())

export class Zip {
  private constructor(private readonly file: Blob, private readonly entries: ReadonlyMap<string, Entry>) {}

  static async open(file: Blob): Promise<Zip> {
    const tailAt = Math.max(0, file.size - TAIL)
    const tail = await view(file.slice(tailAt))
    let last = tail.byteLength - 22
    while (last >= 0 && tail.getUint32(last, true) !== LAST) last -= 1
    if (last < 0) throw new BookProblem('damaged')
    const count = tail.getUint16(last + 10, true)
    const size = tail.getUint32(last + 12, true)
    const at = tail.getUint32(last + 16, true)
    if (count > MOST_ENTRIES || size > MOST_LIST || at + size > file.size) throw new BookProblem('damaged')

    const list = await view(file.slice(at, at + size))
    const names = new TextDecoder()
    const entries = new Map<string, Entry>()
    let row = 0
    for (let seen = 0; seen < count; seen += 1) {
      if (row + CENTRAL_SIZE > list.byteLength || list.getUint32(row, true) !== CENTRAL) throw new BookProblem('damaged')
      const nameSize = list.getUint16(row + 28, true)
      const next = row + CENTRAL_SIZE + nameSize + list.getUint16(row + 30, true) + list.getUint16(row + 32, true)
      if (next > list.byteLength) throw new BookProblem('damaged')
      entries.set(names.decode(new Uint8Array(list.buffer, row + CENTRAL_SIZE, nameSize)), {
        method: list.getUint16(row + 10, true),
        crc: list.getUint32(row + 16, true),
        packed: list.getUint32(row + 20, true),
        size: list.getUint32(row + 24, true),
        at: list.getUint32(row + 42, true),
      })
      row = next
    }
    return new Zip(file, entries)
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }

  /** The size that the archive names. An entry of another size is damaged. */
  sizeOf(name: string): number {
    return this.entries.get(name)?.size ?? 0
  }

  /** One entry, when it has the size and the checksum that the archive names: a damaged one can still inflate to other words. */
  async bytes(name: string, most: number): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.entries.get(name)
    if (!entry || entry.size > most || entry.packed > most) throw new BookProblem('damaged')
    const head = await view(this.file.slice(entry.at, entry.at + LOCAL_SIZE))
    if (head.byteLength < LOCAL_SIZE || head.getUint32(0, true) !== LOCAL) throw new BookProblem('damaged')
    const start = entry.at + LOCAL_SIZE + head.getUint16(26, true) + head.getUint16(28, true)
    const packed = this.file.slice(start, start + entry.packed)
    if (packed.size !== entry.packed) throw new BookProblem('damaged')
    if (entry.method !== 0 && entry.method !== 8) throw new BookProblem('damaged')
    const read = entry.method === 0 ? new Uint8Array(await packed.arrayBuffer()) : await inflate(packed, entry.size)
    if (read.length !== entry.size || crc32(read) !== entry.crc) throw new BookProblem('damaged')
    return read
  }
}

async function inflate(packed: Blob, most: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = packed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length
      if (size > most) throw new BookProblem('damaged')
      parts.push(part.value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error instanceof BookProblem ? error : new BookProblem('damaged')
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}
