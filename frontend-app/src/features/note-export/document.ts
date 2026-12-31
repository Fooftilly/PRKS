import { t } from '../../i18n'
import type { CitationResources, TextCitation } from '../citations/engine'
import { citationsInText } from '../citations/engine'
import { escapeMarkdown, markdownBibliography, markdownOf, withPictures } from './markdown'
import { mapInlines, plain, type Block, type ExportDocument, type Inline, type Picture } from './model'
import { readCitationHtml } from './read-html'
import type { References } from './references'
import type { ReadNote } from './source'

export interface NoteDocument extends ExportDocument {
  readonly markdown: string
}

/** `resources` is null for a note that cites nothing. */
export function buildDocument(
  title: string, note: ReadNote, references: References, resources: CitationResources | null,
  pictures: ReadonlyMap<string, Picture>, withBibliography: boolean,
): NoteDocument {
  const style = resources && citationsInText([...references.items.values()], resources)
  const citations: TextCitation[] = []
  /** Citations in a sentence of a footnote. The style ends each of them as if it were the whole footnote. */
  const inSentence = new Set<number>()
  const uncited = new Set<string>()
  /** What the first place of each link became, for the Markdown. */
  const written = new Map<number, readonly Inline[]>()

  const nameOf = (at: number): string => {
    const link = note.links[at]!
    const target = references.targets[at]
    return link.text || (target && references.items.get(target.work)!.title) || link.oldTitle || t('work.notes.export.unknownLink')
  }

  const placed = mapInlines(note.blocks, (inline, place) => {
    if (inline.kind === 'picture') return [{ ...inline, alt: inline.alt.replace(note.word, (_all, at: string) => nameOf(Number(at))) }]
    if (inline.kind !== 'reference') return [inline]
    const link = note.links[inline.at]!
    const target = references.targets[inline.at]
    const name = nameOf(inline.at)
    let made: Inline[]
    if (!target || !style) made = [plain(name, inline.marks)]
    else if (place.heading) {
      uncited.add(target.work)
      // A heading has no citation, so a link to a place keeps the words of the note there.
      made = [plain((target.page || target.time) && link.oldTitle || name, inline.marks)]
    } else {
      const inFootnote = style.inNotes && !place.inNote
      const at = citations.push({
        id: target.work, ...(target.page ? { page: target.page } : target.time ? { time: target.time } : {}), note: style.inNotes || place.inNote ? place.note : 0,
      }) - 1
      if (style.inNotes && place.inNote) inSentence.add(at)
      const citation: Inline = { kind: 'reference', at, marks: inFootnote ? {} : inline.marks }
      if (inFootnote) made = [plain(name, inline.marks), { kind: 'footnote', blocks: [{ kind: 'paragraph', inlines: [citation] }] }]
      else made = link.text ? [plain(`${link.text} `, inline.marks), citation] : [citation]
    }
    // The signs of the writer around the link stay in the Markdown.
    if (!written.has(inline.at)) written.set(inline.at, made.map((part) => ('marks' in part ? { ...part, marks: {} } : part)))
    return made
  })

  for (const { id } of citations) uncited.delete(id)
  const formatted = style ? style.format(citations, [...uncited]) : { citations: [], bibliography: [] }
  const cite = (inline: Inline): readonly Inline[] => {
    if (inline.kind !== 'reference') return [inline]
    const html = formatted.citations[inline.at]!
    return readCitationHtml(inSentence.has(inline.at) ? html.replace(/\.$/, '') : html)
      .map((part) => ('marks' in part ? { ...part, marks: { ...inline.marks, ...part.marks } } : part))
  }
  const blocks = mapInlines(placed, cite)
  const levels = blocks.flatMap((block) => (block.kind === 'heading' ? [block.level] : []))
  const bibliography: Block[] = !withBibliography || !formatted.bibliography.length ? [] : [
    { kind: 'heading', level: levels.length ? Math.min(...levels) : 1, inlines: [plain(t('work.notes.export.bibliography'))] },
    ...formatted.bibliography.map((entry): Block => ({ kind: 'paragraph', role: 'bibliography', inlines: readCitationHtml(entry) })),
  ]

  let prefix = 'cite-'
  while (note.marked.includes(`[^${prefix}`)) prefix += 'x'
  const footnotes: string[] = []
  const inMarkdown = (inlines: readonly Inline[]): string => inlines.map((inline) => {
    if (inline.kind !== 'footnote') return markdownOf(cite(inline))
    const inside = inline.blocks.flatMap((block) => (block.kind === 'paragraph' ? block.inlines : []))
    const label = `[^${prefix}${footnotes.length + 1}]`
    footnotes.push(`${label}: ${inMarkdown(inside)}`)
    return label
  }).join('')
  const text = withPictures(note.marked, pictures).replace(note.word, (_all, at: string) =>
    (written.has(Number(at)) ? inMarkdown(written.get(Number(at))!) : escapeMarkdown(nameOf(Number(at)))))
  const markdown = [`# ${escapeMarkdown(title)}`, text.replace(/^(?:[ \t]*\n)+/, '').trimEnd(), footnotes.join('\n'), markdownBibliography(bibliography)]
    .filter(Boolean).join('\n\n')

  return { title, blocks: [...blocks, ...bibliography], pictures, markdown: `${markdown}\n` }
}
