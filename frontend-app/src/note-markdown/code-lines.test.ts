import { expect, it } from 'vitest'
import { marked } from 'marked'
import { codeLines } from './code-blocks'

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
