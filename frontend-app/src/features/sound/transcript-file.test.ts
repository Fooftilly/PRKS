import { describe, expect, it } from 'vitest'
import { cueAt, languageOf, readTranscriptFile } from './transcript-file'

const read = (name: string, content: string | Uint8Array<ArrayBuffer>) => readTranscriptFile(new File([content], name))

describe('a transcript file', () => {
  it('reads SRT, also without empty lines and with Windows line ends', async () => {
    const said = [
      { at_ms: 1000, end_ms: 2500, text: 'He first says\ntwenty ships.' },
      { at_ms: 3_723_040, end_ms: 3_724_000, text: 'Fish & chips < 5' },
    ]
    const file = '\ufeff1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>He first says</i>\r\n{\\an8}twenty   ships.\r\n\r\n'
      + '2\r\n01:02:03,040 --> 01:02:04,000\r\nFish &amp; chips &lt; 5\r\n'
    expect(await read('a.srt', file)).toEqual(said)
    expect(await read('A.SRT', file.replace('\r\n\r\n', '\r\n'))).toEqual(said)
  })

  it('reads VTT with its speakers, and leaves out its notes and styles', async () => {
    expect(await read('a.sr.vtt', [
      'WEBVTT - Talk', '', 'STYLE', '::cue { color: red }', '', 'NOTE 00:01 is the start', '',
      'second', '00:12.000 --> 00:11.000 align:start position:0%', '<v.loud Ana Kovač>Да, <00:12.500><c.yellow>наравно</c></v>', '',
      '00:01.500 --> 00:02.000', '<v Ivo>Zar ne?', '', '00:05.000 --> 00:06.000', '&nbsp;', '',
    ].join('\n'))).toEqual([
      { at_ms: 1500, end_ms: 2000, text: 'Ivo: Zar ne?' },
      { at_ms: 12_000, end_ms: null, text: 'Ana Kovač: Да, наравно' },
    ])
  })

  it('reads a plain text, and takes the times that start its paragraphs', async () => {
    expect(await read('talk.txt', 'Interview, 3:30 pm\n\n[00:12] Hello\nand more\n(1:02:03) – Later\n00:05 of nothing\n01:02:04\nNext line')).toEqual([
      { at_ms: null, end_ms: null, text: 'Interview, 3:30 pm' },
      { at_ms: 12_000, end_ms: null, text: 'Hello' },
      { at_ms: null, end_ms: null, text: 'and more' },
      { at_ms: 3_723_000, end_ms: null, text: 'Later' },
      { at_ms: null, end_ms: null, text: '00:05 of nothing' },
      { at_ms: 3_724_000, end_ms: null, text: 'Next line' },
    ])
  })

  it('keeps the paragraphs without a time beside the subtitles of a text file', async () => {
    const said = 'Recorded in June.\n\n1\n00:00:05,000 --> 00:00:06,000\nLater\n\nA pause.\n\n2\n00:00:01,000 --> 00:00:02,000\nFirst\n'
    expect((await read('talk.txt', said) as { at_ms: number | null; text: string }[]).map(({ at_ms, text }) => [at_ms, text])).toEqual([
      [null, 'Recorded in June.'], [1000, 'First'], [5000, 'Later'], [null, 'A pause.'],
    ])
    expect(await read('talk.srt', said)).toHaveLength(2)
    const timed = '[00:10] Introduction\n\n1\n00:00:20,000 --> 00:00:25,000\nLater\n\n[00:12] is too early\n\n(00:30)\nThe end\n'
    expect((await read('talk.txt', timed) as { at_ms: number | null; text: string }[]).map(({ at_ms, text }) => [at_ms, text])).toEqual([
      [10000, 'Introduction'], [20000, 'Later'], [null, '[00:12] is too early'], [30000, 'The end'],
    ])
    expect(await read('talk.txt', 'WEBVTT\n\nNOTE by hand\n\n00:01.000 --> 00:02.000\nHi')).toEqual([{ at_ms: 1000, end_ms: 2000, text: 'Hi' }])
  })

  it('reads UTF-16, and tells other letters instead of guessing them', async () => {
    const wide = new Uint8Array([0xff, 0xfe, ...[...'Žena'].flatMap((letter) => [letter.charCodeAt(0) & 255, letter.charCodeAt(0) >> 8])])
    expect(await read('a.txt', wide)).toEqual([{ at_ms: null, end_ms: null, text: 'Žena' }])
    expect(await read('a.txt', new Uint8Array([0x8e, 0x65, 0x6e, 0x61]))).toBe('letters')
    expect(await read('a.txt', 'a\0b')).toBe('letters')
  })

  it('tells why it cannot take a file', async () => {
    expect(await read('talk.docx', 'text')).toBe('kind')
    expect(await read('a.txt', ' \n\n')).toBe('empty')
    expect(await read('a.srt', 'only words')).toBe('empty')
    expect(await read('a.txt', 'a\n'.repeat(20_001))).toBe('long')
    expect(await read('a.txt', 'a'.repeat(2_000_001))).toBe('long')
  })
})

it('reads tags that never close in one pass', async () => {
  for (const open of ['<v ', '<v.a ', '<b ', '{\\', '<v' + ' '.repeat(50_000)]) {
    const text = open.repeat(Math.ceil(50_000 / open.length))
    const started = performance.now()
    await readTranscriptFile(new File([`00:00:01,000 --> 00:00:02,000\n${text}a`], 'a.srt'))
    expect(performance.now() - started).toBeLessThan(1000)
  }
})

it('knows the language that a file name ends in', () => {
  expect(['talk.sr.vtt', 'talk.pt-br.srt', 'talk.srt', 'part.two.srt'].map(languageOf)).toEqual(['sr', 'pt-BR', undefined, undefined])
})

it('finds the part that is said now', () => {
  const cues = [null, 1000, null, 5000].map((at_ms) => ({ at_ms, end_ms: null, text: 'a' }))
  expect([0, 1, 4.9, 5, 99].map((time) => cueAt(cues, time))).toEqual([-1, 1, 1, 3, 3])
})
