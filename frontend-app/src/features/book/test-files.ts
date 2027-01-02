import { crc32 } from '../../domain/crc32'

/** EPUB files for tests. The entries are stored, not packed, unless `pack` packs them. */

const bytes = (text: string) => new TextEncoder().encode(text)

export interface TestEntry {
  readonly name: string
  readonly data: Uint8Array<ArrayBuffer>
  readonly method?: number
  /** The size that the archive names. */
  readonly size?: number
  /** The bytes before they are packed, for their checksum. */
  readonly whole?: Uint8Array
}

export function zipOf(entries: readonly TestEntry[]): Blob {
  const parts: Uint8Array<ArrayBuffer>[] = []
  const list: Uint8Array<ArrayBuffer>[] = []
  let at = 0
  for (const { name, data, method = 0, size = data.length, whole = data } of entries) {
    const called = bytes(name)
    const head = new DataView(new ArrayBuffer(30))
    head.setUint32(0, 0x04034b50, true)
    head.setUint16(26, called.length, true)
    const row = new DataView(new ArrayBuffer(46))
    row.setUint32(0, 0x02014b50, true)
    row.setUint16(10, method, true)
    row.setUint32(16, crc32(whole), true)
    row.setUint32(20, data.length, true)
    row.setUint32(24, size, true)
    row.setUint16(28, called.length, true)
    row.setUint32(42, at, true)
    parts.push(new Uint8Array(head.buffer), called, data)
    list.push(new Uint8Array(row.buffer), called)
    at += 30 + called.length + data.length
  }
  const last = new DataView(new ArrayBuffer(22))
  last.setUint32(0, 0x06054b50, true)
  last.setUint16(10, entries.length, true)
  last.setUint32(12, list.reduce((sum, one) => sum + one.length, 0), true)
  last.setUint32(16, at, true)
  return new Blob([...parts, ...list, new Uint8Array(last.buffer)])
}

export const page = (body: string) => '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
  + `<head><title>Head</title></head><body>${body}</body></html>`

const CONTAINER = '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
  + '<rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'

/** A book with these sections. `files` adds entries or replaces them. */
export function bookOf(sections: Readonly<Record<string, string>>, { nav = '', ncx = '', files = {} }: {
  readonly nav?: string
  readonly ncx?: string
  readonly files?: Readonly<Record<string, string>>
} = {}): Blob {
  const names = Object.keys(sections)
  const items = names.map((name) => `<item id="${name}" href="text/${name}.xhtml" media-type="application/xhtml+xml"/>`).join('')
    + '<item id="map" href="images/map.png" media-type="image/png"/>'
    + (nav ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' : '')
    + (ncx ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : '')
  const entries: Record<string, string> = {
    'META-INF/container.xml': CONTAINER,
    'OEBPS/package.opf': '<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
      + `<dc:language>en</dc:language></metadata><manifest>${items}</manifest>`
      + `<spine${ncx ? ' toc="ncx"' : ''}>${names.map((name) => `<itemref idref="${name}"/>`).join('')}</spine></package>`,
    'OEBPS/images/map.png': 'png',
    ...(nav ? { 'OEBPS/nav.xhtml': page(nav) } : {}),
    ...(ncx ? { 'OEBPS/toc.ncx': `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>${ncx}</navMap></ncx>` } : {}),
    ...Object.fromEntries(names.map((name) => [`OEBPS/text/${name}.xhtml`, page(sections[name]!)])),
    ...files,
  }
  return zipOf(Object.entries(entries).map(([name, text]) => ({ name, data: bytes(text) })))
}
