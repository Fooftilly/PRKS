/** Reads what is said in a recording from an `.srt`, a `.vtt` or a text file. */
import type { TranscriptCue } from '../../api/recordings'

export type TranscriptProblem = 'kind' | 'letters' | 'empty' | 'long'

// As much as the server keeps (`backend/domain/works/transcripts.py`).
const MOST_CUES = 20_000
const MOST_CHARACTERS = 2_000_000
const MOST_BYTES = 10 * 1024 * 1024

const TIME = String.raw`((?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)`
const TIMING = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}(?:\s|$)`)
/** A time that starts a paragraph of a plain text: `12:34 …`, `[01:02:03] …`, `(12:34) …`. */
const STAMP = new RegExp(String.raw`^[[(]?${TIME}[\])]?(?=\s|$)[\s–—-]*`)

function milliseconds(written: string): number | null {
  const [clock, fraction = ''] = written.split(/[.,]/)
  const parts = clock!.split(':').map(Number)
  if (parts.slice(1).some((part) => part > 59)) return null
  const whole = parts.reduce((sum, part) => sum * 60 + part, 0)
  return whole * 1000 + Number(fraction.padEnd(3, '0') || 0)
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", '#39': "'", lrm: '\u200e', rlm: '\u200f' }

/**
 * The words of a subtitle without its styles. A speaker (`<v Ana>`) stays as "Ana: ".
 * No pattern goes over the next `<` or `{`, so a file of tags that never close is read in one pass.
 */
function words(subtitle: string): string {
  return subtitle
    .replace(/<v(?:\.[^\s<>]*)?\s([^<>]*)>/gi, (_, name: string) => (name.trim() ? `${name.trim()}: ` : ''))
    .replace(/<\/?(?:b|i|u|s|c|v|ruby|rt|lang|font|span)(?:[\s.][^<>]*)?>|<[\d:.]+>|\{\\[^{}]*\}/gi, '')
    .replace(/&(#39|[a-z]+);/gi, (whole, name: string) => NAMED[name.toLowerCase()] ?? whole)
}

const tidy = (text: string) => text.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')

const NUMBER = /^\s*\d+\s*$/

/** Reads the lines of a plain text one after another, with the time that a line starts with. */
class Paragraphs {
  private last = 0
  private waiting: number | null = null

  /** Null for a line without words: its time is for the next one. */
  read(line: string): TranscriptCue | null {
    const written = line.trim()
    const stamp = STAMP.exec(written)
    const at = stamp && milliseconds(stamp[1]!)
    const starts = at !== null && at >= this.last
    if (starts) this.waiting = this.last = at
    const text = tidy(starts ? written.slice(stamp![0].length) : written)
    if (!text) return null
    const cue = { at_ms: this.waiting, end_ms: null, text }
    this.waiting = null
    return cue
  }

  /** A subtitle stands here, with a time of its own. */
  pass(start: number | null): void {
    this.waiting = null
    this.last = start ?? this.last
  }
}

/** `mixed`: a text file, whose lines between the subtitles are said too. */
function subtitles(lines: readonly string[], mixed: boolean): TranscriptCue[] {
  const cues: TranscriptCue[] = []
  const between = new Paragraphs()
  for (let at = 0; at < lines.length; at += 1) {
    const [, from, to] = TIMING.exec(lines[at]!) ?? []
    if (!from || !to) {
      const numbers = NUMBER.test(lines[at]!) && TIMING.test(lines[at + 1] ?? '')
      const cue = mixed && !numbers ? between.read(lines[at]!) : null
      if (cue) cues.push(cue)
      continue
    }
    const said: string[] = []
    while (lines[at + 1]?.trim() && !TIMING.test(lines[at + 1]!)) said.push(lines[at += 1]!)
    // The number of the next subtitle, when no empty line stands before it.
    if (lines[at + 1]?.trim() && NUMBER.test(said.at(-1) ?? '')) said.pop()
    const text = tidy(words(said.join('\n')))
    const [start, end] = [milliseconds(from), milliseconds(to)]
    between.pass(start)
    if (text && (start !== null || mixed)) cues.push({ at_ms: start, end_ms: start !== null && end !== null && end >= start ? end : null, text })
  }
  // A part without a time stays behind the one that it follows.
  let last = 0
  return cues.map((cue) => ({ cue, order: last = cue.at_ms ?? last })).sort((one, other) => one.order - other.order).map(({ cue }) => cue)
}

function paragraphs(lines: readonly string[]): TranscriptCue[] {
  const reader = new Paragraphs()
  return lines.map((line) => reader.read(line)).filter((cue) => cue !== null)
}

function decoded(bytes: ArrayBuffer): string | null {
  const [first, second] = new Uint8Array(bytes)
  const wide = first === 0xff && second === 0xfe ? 'utf-16le' : first === 0xfe && second === 0xff ? 'utf-16be' : 'utf-8'
  try {
    return new TextDecoder(wide, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The parts of a transcript, or why there are none. */
export async function readTranscriptFile(file: File): Promise<TranscriptCue[] | TranscriptProblem> {
  const kind = /\.(srt|vtt|txt|text|md)$/i.exec(file.name)?.[1]?.toLowerCase()
  if (!kind) return 'kind'
  if (file.size > MOST_BYTES) return 'long'
  const text = decoded(await file.arrayBuffer())
  if (text === null || text.includes('\0')) return 'letters'
  const lines = text.replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').split(/\r\n?|\n/)
  const subtitle = kind === 'srt' || kind === 'vtt' || /^WEBVTT(?:\s|$)/.test(lines[0]!)
  const cues = subtitle || lines.some((line) => TIMING.test(line)) ? subtitles(lines, !subtitle) : paragraphs(lines)
  if (!cues.length) return 'empty'
  if (cues.length > MOST_CUES || cues.reduce((sum, cue) => sum + cue.text.length, 0) > MOST_CHARACTERS) return 'long'
  return cues
}

/** The language that a file name ends in, as `sr` in `talk.sr.vtt`, for the screen reader. */
export function languageOf(name: string): string | undefined {
  const tag = /\.([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\.[a-z]+$/.exec(name)?.[1]
  try {
    // Only a language that the browser can name: "two" in `part.two.srt` is none.
    return tag && new Intl.DisplayNames('en', { type: 'language', fallback: 'none' }).of(tag) ? Intl.getCanonicalLocales(tag)[0] : undefined
  } catch {
    return undefined
  }
}

/** The part that is said at `time`, in seconds: the last one that started. -1 before the first. */
export function cueAt(cues: readonly TranscriptCue[], time: number): number {
  const now = time * 1000
  let found = -1
  for (const [at, cue] of cues.entries()) {
    if (cue.at_ms == null) continue
    if (cue.at_ms > now) break
    found = at
  }
  return found
}
