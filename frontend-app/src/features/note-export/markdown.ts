import { codeLines } from '../../note-markdown/code-blocks'
import type { Block, Inline, Picture } from './model'

/** A sign that makes a heading or opens a list only does so at the start of a line, where a name can stand. */
const escapeText = (text: string) => text.replace(/[\\`*_[\]<>|~$]/g, '\\$&').replace(/(?<=\[)\^/g, '\\^').replace(/=(?==)/g, '\\=').replace(/&(?=#?\w+;)/g, '\\&')
  .replace(/^(\s*)(?=(?:#{1,6}|[-+=]|-{2,})(?:\s|$))/, '$1\\').replace(/^(\s*\d{1,9})(?=[.)](?:\s|$))/, '$1\\')

export function markdownOf(inlines: readonly Inline[]): string {
  return inlines.map((inline) => {
    if (inline.kind === 'break') return '  \n'
    if (inline.kind !== 'text') return ''
    const { text, marks, href } = inline
    // A sign of emphasis beside a space is only a sign.
    const [, before, word, after] = /^(\s*)([^]*?)(\s*)$/.exec(text) as unknown as [string, string, string, string]
    if (!word) return text
    let out = escapeText(word)
    if (marks.sup) out = `<sup>${out}</sup>`
    if (marks.sub) out = `<sub>${out}</sub>`
    if (marks.italic) out = `*${out}*`
    if (marks.bold) out = `**${out}**`
    return `${before}${href ? `[${out}](<${href}>)` : out}${after}`
  }).join('')
}

/**
 * A code span, which stays as it is, a picture up to the end of its address, or the line that gives
 * the address of `![text][name]`. None goes over an empty line.
 */
const PICTURE = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\1(?!`)|(?<!\\)(!\[(?:\\.|(?!\n[ \t]*\n)[^\\\[\]]|\[[^\[\]\n]*\])*\]\([ \t]*)(?:<([^<>\n]*)>|((?:[^\s()<>\\]|\\\S|\((?:[^\s()<>\\]|\\\S|\((?:[^\s()<>\\]|\\\S)*\))*\))+))(?=[\s)])|(?<=^|\n)( {0,3}\[(?:\\.|[^\\\[\]])+\]:[ \t]*\n?[ \t]*)(?:<([^<>\n]*)>|([^\s<>]+))(?=\s|$)/g

/** Where a pasted picture is, in the text of a note. No other program can load it. */
const PASTED = 'https://pasted.prks.invalid/'

function dataUri({ type, bytes }: Picture): string {
  let text = ''
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  // i18n-exempt: a data URL
  return `data:image/${type};base64,${btoa(text)}`
}

/** The pictures that only PRKS serves, written into the text itself. */
export function withPictures(text: string, pictures: ReadonlyMap<string, Picture>): string {
  const lines = text.split('\n')
  const code = codeLines((at) => lines[at], lines.length - 1)
  return text.replace(PICTURE, (
    all: string, _ticks?: string, inline?: string, inlineAngled?: string, inlineBare?: string,
    line?: string, lineAngled?: string, lineBare?: string, at = 0,
  ) => {
    const start = inline ?? line
    const src = (inlineAngled ?? inlineBare ?? lineAngled ?? lineBare)?.replace(/\\([!-/:-@[-`{-~])/g, '$1')
    const picture = pictures.get(src?.startsWith(PASTED) ? window.prksRemoteImageSrc?.(src) ?? '' : src?.startsWith('/') ? src : '')
    if (!picture || code[text.slice(0, at).split('\n').length - 1]) return all
    return `${start}${dataUri(picture)}`
  })
}

export function markdownBibliography(blocks: readonly Block[]): string {
  return blocks.map((block) => {
    if (block.kind === 'heading') return `${'#'.repeat(block.level)} ${markdownOf(block.inlines)}`
    return block.kind === 'paragraph' ? markdownOf(block.inlines) : ''
  }).join('\n\n')
}

export { escapeText as escapeMarkdown }
