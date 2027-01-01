/**
 * Read-only Work right-panel display.
 *
 * The coordinator supplies records it already resolved. This module does not
 * read durable operations, and it does not treat metadata or role overlays as
 * the editor base. #291 measures saves against `editor`. #294 reads
 * `display` people, tags, folder, and playlist.
 */
import { rightsText } from '../../api/sources'
import { parseServerInstant } from '../../domain/server-time'
import { sourceOf } from '../../domain/sources'
import { formatters, t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { languageName } from './languages'
import { paperCopy } from './paper-copy'

export interface WorkPanelTag {
  readonly id: string
  readonly name: string
  readonly color: string
  /** A change of this tag waits for a new try or an answer, so another one cannot start. */
  readonly waiting: boolean
}

export interface WorkPanelPerson {
  readonly personId: string
  readonly roleType: string
  readonly displayName: string
  readonly canonicalName: string
  readonly orderIndex: string
}

export interface WorkPanelLink {
  readonly id: string
  readonly title: string
}

export interface WorkPanelDocType {
  readonly value: string
  readonly label: string
}

/** Acknowledged Work plus source and placement. Not the pending overlay. */
export interface WorkPanelEditorBase {
  readonly id: string
  readonly fields: Readonly<Record<string, string>>
  readonly folderId: string
  readonly folderTitle: string
  readonly playlistId: string
  readonly playlistTitle: string
  readonly sourceKind: string
  readonly filePath: string
  /** The outside source of the PDF. */
  readonly savedFrom: WorkPanelSavedFrom | null
  readonly pdfWithoutText: boolean
  /** The e-book of the source. */
  readonly book: Readonly<{ url: string }> | null
}

function bookOf(book: unknown): Readonly<{ url: string }> | null {
  const url = (book as { url?: unknown } | null | undefined)?.url
  return typeof url === 'string' ? { url } : null
}

export interface WorkPanelDisplay {
  readonly title: string
  readonly status: string
  readonly docType: WorkPanelDocType
  readonly year: string
  readonly publishedDisplay: string
  readonly showPublishedDate: boolean
  readonly publisher: string
  readonly location: string
  readonly edition: string
  readonly journal: string
  readonly volume: string
  readonly issue: string
  readonly pages: string
  readonly isbn: string
  readonly doi: string
  readonly abstract: string
  /** The user's own words, never the author's. */
  readonly mySummary: string
  readonly authorText: string
  readonly thumbPage: string
  readonly sourceUrl: string
  readonly sourceUrlHref: string
  /** The Work's own citation style id, or '' for the Library's default. */
  readonly citationStyle: string
  readonly language: string
  readonly onPaper: boolean
  readonly paperPlace: string
  readonly borrowedUntil: string
  readonly quotePermission: string
  readonly archiveName: string
  readonly archiveCollection: string
  readonly archiveBox: string
  readonly archiveFolder: string
  readonly showOriginalUrl: boolean
  readonly hasBibliographicText: boolean
  readonly people: readonly WorkPanelPerson[]
  readonly tags: readonly WorkPanelTag[]
  readonly folder: WorkPanelLink | null
  readonly playlist: WorkPanelLink | null
  readonly peopleCount: number
  readonly tagsCount: number
  readonly statusIcon: string
}

export interface WorkPanelReadModel {
  readonly ownerTabId: string
  readonly ownerGeneration: number
  readonly workId: string
  readonly editor: WorkPanelEditorBase
  readonly display: WorkPanelDisplay
}

export interface WorkPanelReadInput {
  readonly ownerTabId: string
  readonly ownerGeneration: number
  readonly workId: string
  readonly work: Record<string, unknown> | null
  readonly effectiveWork?: Record<string, unknown> | null
  readonly tags?: readonly unknown[] | null
  readonly sourceKind?: string
  readonly publishedDisplay?: string
  readonly docType?: Partial<WorkPanelDocType> | null
  readonly statusIcon?: string
}

export const WORK_PANEL_EDITOR_FIELDS = [
  'title',
  'status',
  'doc_type',
  'year',
  'published_date',
  'publisher',
  'location',
  'edition',
  'journal',
  'volume',
  'issue',
  'pages',
  'isbn',
  'doi',
  'source_url',
  'abstract',
  'thumb_page',
  'author_text',
  'citation_style',
  'language',
  'copy_kind',
  'copy_place',
  'borrowed_until',
  'quote_permission',
  'archive_name',
  'archive_collection',
  'archive_box',
  'archive_folder',
  'my_summary',
] as const

const BIB_FIELDS = [
  'publisher',
  'location',
  'edition',
  'journal',
  'volume',
  'issue',
  'pages',
  'isbn',
  'doi',
] as const

function text(value: unknown): string {
  if (value == null) return ''
  return String(value)
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** Where the PDF was saved from, as the server stores it. */
export type WorkPanelSavedFrom = Readonly<Record<'source' | 'id' | 'url' | 'version' | 'rights' | 'date', string>>

function savedFromOf(work: Record<string, unknown> | null): WorkPanelSavedFrom | null {
  const from = record(work?.saved_from)
  if (!from) return null
  return Object.freeze({
    source: text(from.source), id: text(from.id), url: text(from.url), version: text(from.version), rights: text(from.rights), date: text(from.date),
  })
}

export function savedFromLine(from: WorkPanelSavedFrom): { href: string; text: string } {
  const said = [
    sourceOf(from.source)?.name ?? from.source, from.id, from.version && t('addSource.item.version', { version: from.version }), rightsText(from.rights),
    formatters().date(parseServerInstant(from.date)),
  ]
  return { href: safeHttpUrl(from.url), text: joinFacts(said) }
}

function editorFields(work: Record<string, unknown> | null): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const key of WORK_PANEL_EDITOR_FIELDS) {
    fields[key] = text(work?.[key])
  }
  return Object.freeze(fields)
}

function link(id: unknown, title: unknown): WorkPanelLink | null {
  const linkId = text(id).trim()
  const linkTitle = text(title).trim()
  if (!linkId && !linkTitle) return null
  return Object.freeze({ id: linkId, title: linkTitle || linkId })
}

/** A folder placement is a route. A title with no id is not a folder. */
function folderPlacement(id: unknown, title: unknown): WorkPanelLink | null {
  const linkId = text(id).trim()
  if (!linkId) return null
  const linkTitle = text(title).trim()
  return Object.freeze({ id: linkId, title: linkTitle || linkId })
}

function personName(role: Record<string, unknown>): string {
  const credit = text(role.credit_name).trim()
  if (credit) return credit
  const named = text(role.name).trim()
  if (named) return named
  const combined = `${text(role.first_name).trim()} ${text(role.last_name).trim()}`.trim()
  return combined || t('work.panel.person')
}

function canonicalName(role: Record<string, unknown>, displayName: string): string {
  const combined = `${text(role.first_name).trim()} ${text(role.last_name).trim()}`.trim()
  return combined || text(role.name).trim() || displayName
}

function peopleFrom(source: Record<string, unknown> | null): WorkPanelPerson[] {
  const roles = source && Array.isArray(source.roles) ? source.roles : []
  const people: WorkPanelPerson[] = []
  for (const row of roles) {
    const role = record(row)
    if (!role) continue
    const displayName = personName(role)
    const personId = text(role.person_id || role.id).trim()
    people.push(
      Object.freeze({
        personId,
        roleType: text(role.role_type).trim() || 'Linked', // i18n-exempt: role value; roleLabel shows it
        displayName,
        canonicalName: canonicalName(role, displayName),
        orderIndex: role.order_index == null || role.order_index === '' ? '0' : text(role.order_index),
      }),
    )
  }
  return people
}

/** Only absolute HTTP(S) destinations may become clickable external links. */
export function safeHttpUrl(value: string): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

/** Values from older backups and sync peers can bypass current write checks. */
export function safeTagColorCss(value: string): string {
  const color = String(value || '').trim()
  return /^#(?:[\da-fA-F]{3,4}|[\da-fA-F]{6}|[\da-fA-F]{8})$/.test(color) ? color : '#6d6cf7'
}

function tagsFrom(rows: readonly unknown[] | null | undefined): WorkPanelTag[] {
  if (!Array.isArray(rows)) return []
  const tags: WorkPanelTag[] = []
  for (const row of rows) {
    const tag = record(row)
    if (!tag) continue
    const name = text(tag.name).trim()
    const id = text(tag.id).trim()
    if (!id && !name) continue
    tags.push(Object.freeze({ id, name, color: safeTagColorCss(text(tag.color)), waiting: tag.waiting === true }))
  }
  return tags
}

function docTypeOf(input: WorkPanelReadInput, raw: string): WorkPanelDocType {
  const supplied = input.docType
  const value = text(supplied?.value || raw || 'misc').trim() || 'misc'
  return Object.freeze({
    value,
    label: text(supplied?.label || value),
  })
}

export function projectWorkPanelRead(input: WorkPanelReadInput): WorkPanelReadModel {
  const work = record(input.work)
  const effective = record(input.effectiveWork) ?? work
  const folder = folderPlacement(work?.folder_id ?? record(work?.folder)?.id, work?.folder_title ?? record(work?.folder)?.title)
  const playlist = link(work?.playlist_id, work?.playlist_title)
  const people = peopleFrom(effective)
  const tags = tagsFrom(input.tags)
  const year = text(effective?.year).trim()
  const sourceUrl = text(effective?.source_url).trim()
  const sourceKind = text(input.sourceKind).trim()
  const abstract = text(effective?.abstract)
  const publisher = text(effective?.publisher)
  const location = text(effective?.location)
  const edition = text(effective?.edition)
  const journal = text(effective?.journal)
  const volume = text(effective?.volume)
  const issue = text(effective?.issue)
  const pages = text(effective?.pages)
  const isbn = text(effective?.isbn)
  const doi = text(effective?.doi)
  const authorText = text(effective?.author_text).trim()
  const language = text(effective?.language)
  const thumbPage = text(effective?.thumb_page).trim()
  const paper = paperCopy(effective)
  const archive = {
    archiveName: text(effective?.archive_name).trim(),
    archiveCollection: text(effective?.archive_collection).trim(),
    archiveBox: text(effective?.archive_box).trim(),
    archiveFolder: text(effective?.archive_folder).trim(),
  }
  const docType = docTypeOf(input, text(effective?.doc_type))
  const showOriginalUrl = sourceKind === 'pdf' && !!sourceUrl
  const showPublishedDate = !year || docType.value === 'archival'
  const publishedDisplay = text(input.publishedDisplay).trim()
  const hasBibliographicText = !!(
    year ||
    (showPublishedDate && publishedDisplay) ||
    publisher ||
    location ||
    edition ||
    journal ||
    volume ||
    issue ||
    pages ||
    isbn ||
    doi ||
    abstract ||
    authorText ||
    paper.onPaper ||
    Object.values(archive).some(Boolean) ||
    thumbPage ||
    language ||
    text(effective?.quote_permission).trim() ||
    sourceUrl
  )
  const status = text(effective?.status).trim() || 'Not Started' // i18n-exempt: stored status value
  const display: WorkPanelDisplay = Object.freeze({
    title: text(effective?.title),
    status,
    docType,
    year,
    publishedDisplay,
    showPublishedDate,
    publisher,
    location,
    edition,
    journal,
    volume,
    issue,
    pages,
    isbn,
    doi,
    abstract,
    mySummary: text(effective?.my_summary).trim(),
    authorText,
    thumbPage,
    sourceUrl,
    sourceUrlHref: safeHttpUrl(sourceUrl),
    citationStyle: text(effective?.citation_style).trim(),
    quotePermission: text(effective?.quote_permission).trim(),
    language,
    ...archive,
    ...paper,
    showOriginalUrl,
    hasBibliographicText,
    people: Object.freeze(people),
    tags: Object.freeze(tags),
    folder,
    playlist,
    peopleCount: people.length,
    tagsCount: tags.length,
    statusIcon: text(input.statusIcon).trim(),
  })
  const editor: WorkPanelEditorBase = Object.freeze({
    id: text(work?.id || input.workId),
    fields: editorFields(work),
    folderId: folder?.id ?? '',
    folderTitle: folder?.title ?? '',
    playlistId: playlist?.id ?? '',
    playlistTitle: playlist?.title ?? '',
    sourceKind,
    filePath: text(work?.file_path).trim(),
    pdfWithoutText: work?.pdf_without_text === true,
    book: bookOf(work?.book),
    savedFrom: savedFromOf(work),
  })
  return Object.freeze({
    ownerTabId: text(input.ownerTabId),
    ownerGeneration: input.ownerGeneration,
    workId: text(input.workId),
    editor,
    display,
  })
}

export function workPanelBibFields(display: WorkPanelDisplay): readonly { field: string; label: string; value: string }[] {
  const labels: Record<(typeof BIB_FIELDS)[number], string> = {
    publisher: t('work.meta.publisher'),
    location: t('work.lookup.field.location'),
    edition: t('work.meta.edition'),
    journal: t('work.meta.journal'),
    volume: t('work.meta.volume'),
    issue: t('work.meta.issue'),
    pages: t('work.meta.pages'),
    isbn: t('work.meta.isbn'),
    doi: t('work.meta.doi'),
  }
  const rows: { field: string; label: string; value: string }[] = []
  // Same order as `PRKS_SYNCED_WORK_FIELDS` inside `prksWorkBibRowsHtml`.
  // Title, status, type, year, published date, and abstract already have their own slots.
  const thumbPage = text(display.thumbPage).trim()
  if (thumbPage) rows.push(Object.freeze({ field: 'thumb_page', label: t('work.panel.thumbPage'), value: thumbPage }))
  const authorText = text(display.authorText).trim()
  if (authorText) rows.push(Object.freeze({ field: 'author_text', label: t('work.panel.author'), value: authorText }))
  for (const field of BIB_FIELDS) {
    const value = text(display[field]).trim()
    if (value) rows.push(Object.freeze({ field, label: labels[field], value }))
  }
  if (display.language) rows.push(Object.freeze({ field: 'language', label: t('work.meta.language'), value: languageName(display.language) }))
  for (const [field, label, value] of [
    ['archive_name', t('fieldLabel.work.archiveName'), display.archiveName],
    ['archive_collection', t('fieldLabel.work.archiveCollection'), display.archiveCollection],
    ['archive_box', t('fieldLabel.work.archiveBox'), display.archiveBox],
    ['archive_folder', t('fieldLabel.work.archiveFolder'), display.archiveFolder],
  ] as const) {
    if (value) rows.push(Object.freeze({ field, label, value }))
  }
  if (display.onPaper) {
    rows.push(Object.freeze({ field: 'copy_kind', label: t('fieldLabel.work.copyKind'), value: display.paperPlace || t('work.paper.yes') }))
    if (display.borrowedUntil) {
      rows.push(Object.freeze({ field: 'borrowed_until', label: t('fieldLabel.work.borrowedUntil'), value: display.borrowedUntil }))
    }
  }
  if (display.quotePermission) {
    rows.push(Object.freeze({ field: 'quote_permission', label: t('fieldLabel.work.quotePermission'), value: display.quotePermission }))
  }
  // Listed for every source kind. The PDF card still renders the same value as the link.
  const sourceUrl = text(display.sourceUrl).trim()
  if (sourceUrl) rows.push(Object.freeze({ field: 'source_url', label: t('work.panel.sourceUrl'), value: sourceUrl }))
  return rows
}

function personToRole(person: WorkPanelPerson): Record<string, unknown> {
  return {
    id: person.personId,
    role_type: person.roleType,
    credit_name: person.displayName,
    name: person.canonicalName,
    order_index: person.orderIndex,
  }
}

function displayRecord(current: WorkPanelReadModel): Record<string, unknown> {
  const display = current.display
  return {
    title: display.title,
    status: display.status,
    doc_type: display.docType.value,
    year: display.year,
    publisher: display.publisher,
    location: display.location,
    edition: display.edition,
    journal: display.journal,
    volume: display.volume,
    issue: display.issue,
    pages: display.pages,
    isbn: display.isbn,
    doi: display.doi,
    abstract: display.abstract,
    author_text: display.authorText,
    thumb_page: display.thumbPage,
    source_url: display.sourceUrl,
    citation_style: display.citationStyle,
    quote_permission: display.quotePermission,
    language: display.language,
    archive_name: display.archiveName,
    archive_collection: display.archiveCollection,
    archive_box: display.archiveBox,
    archive_folder: display.archiveFolder,
    copy_kind: display.onPaper ? 'paper' : '',
    copy_place: display.paperPlace,
    borrowed_until: window.prksParsePublishedDateInput?.(display.borrowedUntil) ?? '',
    my_summary: display.mySummary,
    roles: current.display.people.map(personToRole),
  }
}

/** Merge a later overlay into a mounted read model without replacing the editor base. */
export function refreshWorkPanelDisplay(
  current: WorkPanelReadModel,
  patch: {
    readonly effectiveWork?: Record<string, unknown> | null
    readonly people?: readonly unknown[] | null
    readonly tags?: readonly unknown[] | null
    readonly publishedDisplay?: string
    readonly docType?: Partial<WorkPanelDocType> | null
    readonly statusIcon?: string
  },
): WorkPanelReadModel {
  const effective = record(patch.effectiveWork)
  const metadata = { ...(effective ?? {}) }
  delete metadata.roles
  const effectiveWork: Record<string, unknown> = {
    ...displayRecord(current),
    ...metadata,
  }
  // People stay on the mounted overlay unless this refresh names them.
  // A metadata payload still carries the acknowledged Work's roles.
  effectiveWork.roles = patch.people != null ? patch.people : displayRecord(current).roles
  const nextStatus = text(metadata.status).trim()
  const statusChanged = !!nextStatus && nextStatus !== current.display.status
  const nextDoc = text(metadata.doc_type).trim()
  const docChanged = !!nextDoc && nextDoc !== current.display.docType.value
  return projectWorkPanelRead({
    ownerTabId: current.ownerTabId,
    ownerGeneration: current.ownerGeneration,
    workId: current.workId,
    work: {
      id: current.editor.id,
      ...current.editor.fields,
      folder_id: current.editor.folderId,
      folder_title: current.editor.folderTitle,
      playlist_id: current.editor.playlistId,
      playlist_title: current.editor.playlistTitle,
      file_path: current.editor.filePath,
      pdf_without_text: current.editor.pdfWithoutText,
      book: current.editor.book,
      saved_from: current.editor.savedFrom,
    },
    effectiveWork,
    tags: patch.tags != null ? patch.tags : current.display.tags,
    sourceKind: current.editor.sourceKind,
    publishedDisplay:
      patch.publishedDisplay != null
        ? patch.publishedDisplay
        : effective && text(effective.published_date).trim()
          ? text(effective.published_date)
          : current.display.publishedDisplay,
    docType:
      patch.docType !== undefined
        ? patch.docType
        : docChanged
          ? { value: nextDoc }
          : current.display.docType,
    statusIcon:
      patch.statusIcon != null ? patch.statusIcon : statusChanged ? '' : current.display.statusIcon,
  })
}
