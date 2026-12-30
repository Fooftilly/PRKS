import { expect, it } from 'vitest'
import { marked } from 'marked'
import { codeLines, placeOutsideCode } from './code-blocks'
import { renderNoteMarkdown } from './render'

const STARTS = ['', '', '- ', '  ', '> ', '1. ', '   ', '    ', '- > ', '  > ', '> - ', '>   ', '-\t', '\t', '>\t']

it('finds the code samples that the preview shows, in quotes and lists of every order', () => {
  // About 1 of 4,000 notes differs: marked goes on with an open fence after `> - text` where CommonMark ends it.
  let seed = 5
  const pick = <T>(from: T[]): T => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return from[Math.floor(seed / 2 ** 32 * from.length)]!
  }
  for (let run = 0; run < 3000; run += 1) {
    const lines = Array.from({ length: pick([2, 3, 4, 5, 6]) }, (_, at) => pick(STARTS) + pick([`T${at}`, `T${at}`, '~~~', '', `# T${at}`]))
    let samples = ''
    void marked.walkTokens(marked.lexer(lines.join('\n')), (token) => { if (token.type === 'code') samples += `${token.text}\n` })
    const wanted = lines.map((line, at) => line.includes(`T${at}`) && samples.includes(`T${at}`))
    const found = codeLines((at) => lines[at], lines.length - 1).map((code, at) => code && lines[at]!.includes(`T${at}`))
    expect(found, JSON.stringify(lines)).toEqual(wanted)
  }
})

it('finds the code samples in the footnotes that the preview shows', () => {
  window.prksSanitizeMarkdownPreviewHtml = (html: string) => html
  let seed = 11
  const pick = <T>(from: T[]): T => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return from[Math.floor(seed / 2 ** 32 * from.length)]!
  }
  for (let run = 0; run < 1500; run += 1) {
    const lines = ['Text[^n].', '', '[^n]: Start', ...Array.from({ length: pick([2, 3, 4, 5]) }, (_, at) =>
      pick(['', '  ', '    ', '      ', '        ', '    - ', '      ', '    > ']) + pick([`T${at}`, `T${at}`, '', '~~~']))]
    const body = new DOMParser().parseFromString(renderNoteMarkdown(lines.join('\n')), 'text/html').body
    const samples = Array.from(body.querySelectorAll('pre'), (pre) => pre.textContent).join('\n')
    const wanted = lines.map((line) => /T\d/.test(line) && samples.includes(line.trim().replace(/^[->] /, '')))
    const found = codeLines((at) => lines[at], lines.length - 1).map((code, at) => code && /T\d/.test(lines[at]!))
    expect(found, JSON.stringify(lines)).toEqual(wanted)
  }
  delete window.prksSanitizeMarkdownPreviewHtml
})

it.each([
  ['in a fence', 'a\n```\nb|\n\nc\n```\nd', 'a\n```\nb\n\nc\n```|\nd'],
  ['at the end of its first line', '```js|\nb\n```', '```js\nb\n```|'],
  ['before a fence', 'a\n|```\nb\n```', null],
  ['between two fences', '```\na\n```\n|\n```\nb\n```', null],
  ['in a fence that nothing ends', 'a\n\n```\nb|\nc', 'a\n\n|```\nb\nc'],
  ['in a fence that has only started', 'a\n```|', 'a\n|```'],
  ['in a comment that nothing ends', '<!-- a|\n\nb', '|<!-- a\n\nb'],
  ['in an indented sample', 'a\n\n    b|\n    c\n\nd', 'a\n\n    b\n    c|\n\nd'],
  ['in a fence of a quote', '> ```\n> a|\n\nb', '> ```\n> a|\n\nb'],
  ['in text', 'a| b\n\n```\nc\n```', null],
])('places paragraphs outside of code: %s', (_, from, to) => {
  const caretOf = (text: string) => {
    const before = text.slice(0, text.indexOf('|')).split('\n')
    return { line: before.length - 1, ch: before.at(-1)!.length }
  }
  const lines = from.split('|').join('').split('\n')
  expect(placeOutsideCode((at) => lines[at]!, lines.length - 1, caretOf(from))).toEqual(to === null ? null : caretOf(to))
})
