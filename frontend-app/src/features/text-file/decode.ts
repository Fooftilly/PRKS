/** The letters of a text file. `backend/media/text_file.py` finds the encoding by the same rules for Search. */

/** Letters that Central European files have where Western ones have other signs, and the reverse. Shared letters tell nothing. */
const CENTRAL = new Set([0x8a, 0x8d, 0x8e, 0x9a, 0x9d, 0x9e, 0xb3, 0xb9, 0xc6, 0xc8, 0xd0, 0xe6, 0xe8, 0xf0, 0xf8])
const WESTERN = new Set([0xc0, 0xca, 0xcc, 0xd1, 0xd2, 0xe0, 0xe5, 0xea, 0xec, 0xf1, 0xf2, 0xfb])

/** The code page of a file that is not UTF-8: Cyrillic words are runs of high bytes, Latin ones have single accents. */
function codePage(bytes: Uint8Array): string {
  let high = 0
  let inRuns = 0
  let central = 0
  let western = 0
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at]!
    if (byte < 0x80) continue
    high += 1
    if (byte >= 0xc0 && bytes[at + 1]! >= 0xc0) inRuns += 1
    if (CENTRAL.has(byte)) central += 1
    if (WESTERN.has(byte)) western += 1
  }
  if (inRuns > high / 2) return 'windows-1251'
  return central > western ? 'windows-1250' : 'windows-1252'
}

function encodingOf(bytes: Uint8Array, cut: boolean): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  const start = bytes.subarray(0, 2000)
  const empty = [0, 0]
  start.forEach((byte, at) => { if (!byte) empty[at % 2]! += 1 })
  if (empty[1]! > start.length / 5) return 'utf-16le'
  if (empty[0]! > start.length / 5) return 'utf-16be'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut })
    return 'utf-8'
  } catch {
    return codePage(bytes.subarray(0, 1_000_000))
  }
}

/** `cut`: the file goes on after `bytes`, so the last letter can miss a part. */
export function decodeText(bytes: Uint8Array, cut = false): { text: string; encoding: string } {
  const encoding = encodingOf(bytes, cut)
  return { text: new TextDecoder(encoding).decode(bytes), encoding }
}
