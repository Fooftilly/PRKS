/** An annotated bibliography: each file's citation with a few sentences under it. */
import type { CslItem } from '../../api/citations'
import { t } from '../../i18n'
import { entriesById, type CitationResources } from '../citations/engine'
import type { NoteDocument } from '../note-export/document'
import { escapeMarkdown, markdownBibliography } from '../note-export/markdown'
import { plain, type Block, type Inline } from '../note-export/model'
import { readCitationHtml } from '../note-export/read-html'
import type { BibliographyPart } from './opening'

export const BIBLIOGRAPHY_ORDERS = ['author', 'year', 'title', 'list'] as const
export type BibliographyOrder = (typeof BIBLIOGRAPHY_ORDERS)[number]

export interface BibliographyFiles {
  readonly items: ReadonlyMap<string, CslItem>
  readonly tags: Readonly<Record<string, readonly string[]>>
}

export interface BibliographyChoices {
  readonly title: string
  readonly summary: boolean
  readonly abstract: boolean
  readonly tags: boolean
  readonly headings: boolean
  readonly order: BibliographyOrder
}

const summaryOf = (item: CslItem): string => item.annote?.trim() ?? ''

/** The files without the user's own words, in the order they came. */
export function withoutSummary(files: BibliographyFiles): CslItem[] {
  return [...files.items.values()].filter((item) => !summaryOf(item))
}

function names(item: CslItem): string {
  return (item.author ?? item.editor ?? []).map(({ family, given, literal }) => literal ?? [family, given].filter(Boolean).join(' ')).join(' ')
}
const year = (item: CslItem): number => Number(item.issued?.['date-parts']?.[0]?.[0] ?? Infinity)
const byText = (a: string, b: string): number => (a && b ? window.prksCompareNames(a, b) : Number(!a) - Number(!b))
const byYear = (a: CslItem, b: CslItem): number => (year(a) === year(b) ? 0 : year(a) < year(b) ? -1 : 1)

const COMPARE: Readonly<Record<Exclude<BibliographyOrder, 'list'>, (a: CslItem, b: CslItem) => number>> = {
  author: (a, b) => byText(names(a) || a.title || '', names(b) || b.title || '') || byYear(a, b) || byText(a.title ?? '', b.title ?? ''),
  year: (a, b) => byYear(a, b) || byText(names(a), names(b)) || byText(a.title ?? '', b.title ?? ''),
  title: (a, b) => byText(a.title ?? '', b.title ?? '') || byYear(a, b),
}

interface Group {
  readonly heading: string
  readonly level: number
  readonly items: readonly CslItem[]
}

function groupsOf(parts: readonly BibliographyPart[], files: BibliographyFiles, choices: BibliographyChoices): Group[] {
  const wanted = choices.headings ? parts : [{ workIds: parts.flatMap(({ workIds }) => workIds) }]
  const groups = wanted.map(({ heading = '', level = 1, workIds }: BibliographyPart): Group => {
    const items = [...new Set(workIds)].flatMap((id) => files.items.get(id) ?? [])
    if (choices.order !== 'list') items.sort(COMPARE[choices.order])
    return { heading, level, items }
  })
  // A heading without files of its own stays while a heading under it has some.
  const kept: Group[] = []
  for (const group of groups.reverse()) {
    const leads = Boolean(group.heading) && (kept[0]?.level ?? 0) > group.level
    if (group.items.length || leads) kept.unshift(group)
  }
  return kept
}

/** The user's text as paragraphs: an empty line starts a new one. */
function paragraphs(text: string, label = ''): Block[] {
  return text.trim().split(/\n\s*\n/).filter(Boolean).map((part, at): Block => ({
    kind: 'paragraph', role: 'annotation',
    inlines: [
      ...(label && !at ? [plain(`${label} `, { italic: true })] : []),
      ...part.split('\n').flatMap((line, row): Inline[] => (row ? [{ kind: 'break' }, plain(line)] : [plain(line)])),
    ],
  }))
}

export function buildBibliography(
  parts: readonly BibliographyPart[], files: BibliographyFiles, choices: BibliographyChoices, resources: CitationResources,
): NoteDocument {
  const groups = groupsOf(parts, files, choices)
  // A numbered style numbers the entries as they come. An own summary stands under the entry, never in it.
  const order = new Map(groups.flatMap(({ items }) => items.map((item) => [item.id, { ...item, annote: undefined }])))
  const entries = entriesById([...order.values()], resources)
  const blocks = groups.flatMap(({ heading, level, items }): Block[] => [
    ...(heading ? [{ kind: 'heading', level: Math.min(level, 6), inlines: [plain(heading)] } as const] : []),
    ...items.flatMap((item): Block[] => [
      { kind: 'paragraph', role: 'bibliography', inlines: readCitationHtml(entries.get(item.id) ?? '') },
      ...(choices.summary ? paragraphs(summaryOf(item)) : []),
      ...(choices.abstract ? paragraphs(item.abstract ?? '', t('citations.annotated.abstractLabel')) : []),
      ...(choices.tags && files.tags[item.id]?.length
        ? paragraphs(files.tags[item.id]!.join(', '), t('citations.annotated.tagsLabel')) : []),
    ]),
  ])
  const title = choices.title.trim()
  const markdown = [title && `# ${escapeMarkdown(title)}`, markdownBibliography(blocks)].filter(Boolean).join('\n\n')
  return { title, blocks, pictures: new Map(), markdown: `${markdown}\n` }
}

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`)

function htmlOf(inlines: readonly Inline[]): string {
  return inlines.map((inline) => {
    if (inline.kind === 'break') return '<br>'
    if (inline.kind !== 'text') return ''
    const { marks, href } = inline
    let out = escapeHtml(inline.text)
    if (marks.sup) out = `<sup>${out}</sup>`
    if (marks.sub) out = `<sub>${out}</sub>`
    if (marks.italic) out = `<i>${out}</i>`
    if (marks.bold) out = `<b>${out}</b>`
    return href ? `<a href="${escapeHtml(href)}">${out}</a>` : out
  }).join('')
}

const textOf = (inlines: readonly Inline[]): string =>
  inlines.map((inline) => (inline.kind === 'text' ? inline.text : inline.kind === 'break' ? '\n' : '')).join('')

/** What the clipboard holds. A word processor reads the indents from the styles; the page never shows this HTML. */
export function clipboardOf({ title, blocks }: NoteDocument): { html: string, text: string } {
  const all: Block[] = title ? [{ kind: 'heading', level: 1, inlines: [plain(title)] }, ...blocks] : [...blocks]
  const html = all.map((block) => {
    if (block.kind === 'heading') {
      const tag = 'h' + block.level
      return `<${tag}>${htmlOf(block.inlines)}</${tag}>`
    }
    if (block.kind !== 'paragraph') return ''
    const indent = block.role === 'annotation' ? 'margin-left:36pt' : 'margin-left:36pt;text-indent:-36pt'
    return `<p style="${indent}">${htmlOf(block.inlines)}</p>`
  }).join('\n')
  const text = all.flatMap((block) => (block.kind === 'heading' || block.kind === 'paragraph' ? [textOf(block.inlines)] : [])).join('\n\n')
  return { html, text }
}
