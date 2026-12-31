import { formatters, t } from '../../i18n'
import { workCardYearPlain } from '../../components/work-card'
import { plainInline, plainLine } from '../passages/quote'
import { placeMarkup } from '../places/place'

export const TEMPLATE_FIELDS = ['title', 'author', 'year', 'date'] as const
export type TemplateField = (typeof TEMPLATE_FIELDS)[number]

export interface NoteTemplateChoice {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly icon: string
  readonly body: string
}

/** One chapter that the outline of the PDF names. `page` is null when its entry leads to no page. */
export interface PdfChapter {
  readonly title: string
  readonly page: number | null
  readonly pageName: string
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ')

/** The name of a chapter in its heading. Signs at the end would close the heading. */
const headingText = (text: string) => plainInline(oneLine(text)).replace(/(^| )(?=#+$)/, '$1\\')

const section = (heading: string) => `## ${heading}\n\n\n\n`
const sections = (...headings: string[]) => headings.map(section).join('').trimEnd() + '\n\n'

function chapterText({ title, page, pageName }: PdfChapter, workId: string): string {
  return section(headingText(title) + (page === null ? '' : ` ${placeMarkup(workId, { kind: 'page', page }, pageName)}`))
}

const FIRST_FOR: Readonly<Record<string, string>> = {
  book: 'chapters', booklet: 'chapters', mastersthesis: 'chapters', phdthesis: 'chapters', proceedings: 'chapters',
  manual: 'chapters', techreport: 'chapters', online: 'summary', unpublished: 'archive', misc: 'archive',
}

/** The templates of PRKS for a note of `workId`, the one that suits the document type first. */
export function builtInTemplates(chapters: readonly PdfChapter[], docType: string, workId: string): NoteTemplateChoice[] {
  const all: NoteTemplateChoice[] = [
    {
      id: 'reading', icon: 'book-open', name: t('work.notes.templates.reading.name'),
      description: t('work.notes.templates.reading.description'),
      body: sections(t('work.notes.templates.reading.claim'), t('work.notes.templates.reading.reasons'),
        t('work.notes.templates.reading.objections'), t('work.notes.templates.reading.view')),
    },
    {
      id: 'summary', icon: 'file-text', name: t('work.notes.templates.summary.name'),
      description: t('work.notes.templates.summary.description'),
      body: `## ${t('work.notes.templates.summary.heading')}\n\n1. \n2. \n3. \n\n` +
        sections(t('work.notes.templates.summary.keep')),
    },
    {
      id: 'archive', icon: 'archive', name: t('work.notes.templates.archive.name'),
      description: t('work.notes.templates.archive.description'),
      body: sections(t('work.notes.templates.archive.signature'), t('work.notes.templates.archive.hands'),
        t('work.notes.templates.archive.dates'), t('work.notes.templates.archive.doubts')),
    },
  ]
  if (chapters.length) {
    all.splice(1, 0, {
      id: 'chapters', icon: 'list-tree', name: t('work.notes.templates.chapters.name'),
      description: t('work.notes.templates.chapters.description'),
      body: chapters.map((chapter) => chapterText(chapter, workId)).join('').trimEnd() + '\n\n',
    })
  }
  const first = FIRST_FOR[docType]
  return [...all.filter((one) => one.id === first), ...all.filter((one) => one.id !== first)]
}

/** The values of the fields for one Work or Note. */
export function templateFields(record: Record<string, unknown>, title: string): Record<TemplateField, string> {
  const author = [record.linked_authors, record.primary_author, record.author_text]
    .map((value) => (typeof value === 'string' ? value.trim() : '')).find(Boolean) ?? ''
  return { title, author, year: workCardYearPlain(record), date: formatters().date(new Date(), 'long') }
}

const FIELD = new RegExp(`\\{\\{\\s*(${TEMPLATE_FIELDS.join('|')})\\s*\\}\\}`, 'gi')

export function fillTemplate(body: string, fields: Record<TemplateField, string>): string {
  return body.replace(FIELD, (_all, name: string) => plainLine(oneLine(fields[name.toLowerCase() as TemplateField])))
}

export interface TemplatePlace { readonly line: number; readonly ch: number }

/** Where writing starts in an inserted template: its first empty list item or free line, else its end. */
export function writingPlace(text: string): number {
  const gap = /\n(?:1\. |[ \t]*\n)(?=[ \t]*\n)/.exec(text)
  return gap ? gap.index + gap[0].length : text.length
}

/**
 * The change that puts `text` into a note as a block of its own at the caret:
 * on the caret's line when that is empty, else after it.
 */
export function templateInsert(lines: readonly string[], caret: TemplatePlace, text: string) {
  const line = lines[caret.line] ?? ''
  const blank = !line.trim()
  const to = { line: caret.line, ch: line.length }
  const before = !blank ? '\n\n' : lines[caret.line - 1]?.trim() ? '\n' : ''
  const block = text.replace(/^\n+/, '')
  const after = lines[caret.line + 1]?.trim() && !/\n[ \t]*\n$/.test(block) ? '\n' : ''
  return {
    from: blank ? { line: caret.line, ch: 0 } : to,
    to,
    text: before + block + after,
    /** The place of the caret afterwards, as an offset into `text`. */
    writeAt: before.length + writingPlace(block),
  }
}
