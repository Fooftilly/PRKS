import type { Block, Inline, Picture } from './model'

const escapeText = (text: string) => text.replace(/[\\`*_[\]<>|~$]/g, '\\$&').replace(/=(?==)/g, '\\=')

export function markdownOf(inlines: readonly Inline[]): string {
  return inlines.map((inline) => {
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

function dataUri({ type, bytes }: Picture): string {
  let text = ''
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  // i18n-exempt: a data URL
  return `data:image/${type};base64,${btoa(text)}`
}

/** The pictures that only PRKS serves, written into the text itself. */
export function withPictures(text: string, pictures: ReadonlyMap<string, Picture>): string {
  let out = text
  for (const [src, picture] of pictures) {
    if (src.startsWith('/') && out.includes(`](${src}`)) out = out.replaceAll(`](${src}`, `](${dataUri(picture)}`)
  }
  return out
}

export function markdownBibliography(blocks: readonly Block[]): string {
  return blocks.map((block) => {
    if (block.kind === 'heading') return `${'#'.repeat(block.level)} ${markdownOf(block.inlines)}`
    return block.kind === 'paragraph' ? markdownOf(block.inlines) : ''
  }).join('\n\n')
}

export { escapeText as escapeMarkdown }
