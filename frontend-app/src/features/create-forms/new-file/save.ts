import { t } from '../../../i18n'
import { formatByteSize } from './byte-size'
import { PUBLICATION_FIELDS, type DurableWorkFields, type RoleLink } from './runtime'
import type { NewPerson } from '../person-options'
import { FOLDER_GONE, FOLDER_NOT_PICKED } from './folder'
import { LARGE_FILE_BYTES } from '../../../api/file-uploads'
import { showCreated, showMessage } from '../../undo/undo'
import { isAbortError, PrksApiError } from '../../../api/http'
import { sourceOf } from '../../../domain/sources'
import { readVideo } from '../../../domain/video-sites'
import type { VideoDetailsResult } from '../../../api/video-details'
import { sourceFailure, SourcePdf, type SavedFrom } from '../../../api/sources'
import { dropPdfUpload, PdfCreatedWithOtherDetails, pdfKeptAfter, SameFileInLibrary, type FurtherPage, type PdfOrigin, type PdfUploadKeys } from '../../../api/works-create'
import { PAGES_MAX, pictureRefused } from '../../pictures/add'
import { processingErrorMessage, uploadWasRefused, type ProcessingDraftFill, type ProcessingNewPerson } from '../../../api/processing-items'

/** `sound` and `film`: a sound file and a video of this device. `ebook`: an EPUB. `text`: Markdown or plain text. `video`: one of a site. `pictures`: one or more, each a page. `library`: the pages stay at a library. `reference`: a file known by its DOI or ISBN, without a PDF. `source`: an item of an outside source. `paper`: one that stands on a shelf. */
export type SourceKind = 'pdf' | 'sound' | 'film' | 'ebook' | 'text' | 'pictures' | 'video' | 'source' | 'library' | 'reference' | 'paper'

const WITH_FILE: ReadonlySet<SourceKind> = new Set(['pdf', 'sound', 'film', 'ebook', 'text', 'pictures', 'source'])
/** What one chosen file makes. */
export const ONE_FILE: ReadonlySet<SourceKind | null> = new Set(['pdf', 'sound', 'film', 'ebook', 'text'])

/** Fields with an inline error under them. */
export type NewFileField = 'file' | 'itemFile' | 'videoUrl' | 'title' | 'folder' | 'people' | 'date' | 'videoDate' | 'playlist' | 'borrowed'

export const SOURCE_MISSING = (): string => t('addSource.missing')
export const BAD_VIDEO_URL = (): string => t('createForms.newFile.error.badVideoUrl')
export const BAD_DATE = (): string => t('createForms.newFile.error.badDate')
export const TITLE_MISSING = (): string => t('createForms.newFile.error.titleMissing')
export const NOTHING_SAVED = (): string => t('createForms.newFile.error.nothingSaved')
export const PLAYLIST_NOT_PICKED = (): string => t('createForms.playlist.notPicked')
export const PERSON_NOT_PICKED = (): string => t('createForms.newFile.error.personNotPicked')
export const PERSON_NOT_ADDED = (): string => t('createForms.newFile.error.personNotAdded')
export const ENRICHMENT_NOT_ADDED = (): string => t('createForms.newFile.error.enrichmentNotAdded')
export const PEOPLE_STILL_SAVING = (): string => t('createForms.newFile.error.peopleStillSaving')
export const PDF_UNCONFIRMED = (): string => t('createForms.newFile.error.pdfUnconfirmed')
export const TAGS_STILL_SAVING = (): string => t('createForms.newFile.error.tagsStillSaving')
export const PDF_NEEDS_CONNECTION = (): string => t('createForms.newFile.error.pdfNeedsConnection')
export const PERSON_GONE = (): string => t('createForms.newFile.error.personGone')
export const PDF_KEPT = (): string => t('createForms.newFile.error.pdfKept')
export const PDF_CREATED_WITH_OTHER_DETAILS = (): string => t('createForms.newFile.error.createdWithOtherDetails')

/** `new_person`: a person who exists in this form only. */
export interface DraftRole extends RoleLink {
  new_person?: NewPerson
}

export interface NewFileDraft {
  kind: SourceKind | null
  /** The PDF, sound file, video, e-book or text to keep: a file from this device, or one the server downloads. */
  pdf: PdfOrigin | null
  /** The pages after the first one of a source of pictures. */
  furtherPages: readonly File[]
  /** Where a PDF that somebody downloaded from an outside source comes from. */
  savedFrom: SavedFrom | null
  /** The PDF of an outside source is wanted, and nobody chose it. */
  pdfMissing: boolean
  /** What plays an item of an outside source that is not kept as a PDF, or null. */
  player: { url: string; picture: string } | null
  /** The address of the IIIF manifest whose pages the new file gets, or ''. */
  manifest: string
  title: string
  status: string
  docType: string
  abstract: string
  year: string
  folderId: string
  folderCommitted: boolean
  /** People search text that was never picked or created. */
  personSearch: string
  videoUrl: string
  videoChannel: string
  videoPublished: string
  playlistId: string
  /** Playlist search text; a query while `playlistId` is empty. */
  playlistSearch: string
  pdfSourceUrl: string
  pdfPublished: string
  thumbPage: string
  privateNotes: string
  publisher: string
  location: string
  edition: string
  journal: string
  volume: string
  issue: string
  pages: string
  isbn: string
  doi: string
  /** Read for `paper` only. */
  copyPlace: string
  borrowedUntil: string
  roles: DraftRole[]
  tags: Array<{ id: string; name: string }>
}

export interface NewFileSaveDeps {
  /** The dialog opening this press belongs to. */
  opening: string
  /** The dialog is still shown, for the same opening. */
  stillOpening: () => boolean
  /** The opening whose Create is running, if any. */
  inFlight: () => string | null
  setInFlight: (opening: string | null) => void
  setBusy: (busy: boolean) => void
  /** This opening's typed person, resolving to "row added". */
  pendingPerson: () => Promise<boolean> | null
  /** This opening's tag and playlist quick-creates, each resolving to success. */
  pendingQuickCreates: () => Array<Promise<boolean>>
  readDraft: () => NewFileDraft
  clearErrors: () => void
  setFieldError: (field: NewFileField, message: string) => void
  focusField: (field: NewFileField) => void
  setPeopleError: (message: string) => void
  setStatus: (message: string) => void
  /** The ISO date for a dd/mm/yyyy entry, '' when it does not parse. */
  parseDate: (raw: string) => string
  /** What the site says about a video, fetching them when this opening has none yet. */
  videoMeta: (url: string) => Promise<VideoDetailsResult | null>
  today: () => string
  createDurably: (
    fields: DurableWorkFields,
    tags: Array<{ id: string; name: string }>,
    people: NewPerson[],
  ) => Promise<{ create?: { entity_id?: string } } | null>
  offlineRefused: (message: string) => boolean
  waitForPeople: (personIds: string[]) => Promise<boolean>
  /** Resolves once the Tags' queued creations reached the server (false: timed out). */
  waitForTags: (tagIds: string[]) => Promise<boolean>
  /** Gives the new Work its pages, once the server has it. Tells whether it did. */
  addLibraryPages: (workId: string, manifest: string) => Promise<boolean>
  /** This opening's upload key for `file`: the same key until the PDF or the opening changes. */
  uploadKeys: (file: PdfOrigin) => PdfUploadKeys
  /** The new Work's id, through Files for Processing (src/api/works-create.ts). */
  createPdfWork: (
    file: PdfOrigin, keys: PdfUploadKeys, draft: ProcessingDraftFill, people: ProcessingNewPerson[], savedFrom: SavedFrom | null,
    pages: readonly FurtherPage[], sending: (number: number) => void,
  ) => Promise<string>
  /** The Library has this file already: the form shows where. */
  showSameFile: (itemId: string, keys: PdfUploadKeys) => void
  /** The Work exists: stale the cached projections it joins (never Recent). */
  markCreated: (changes: { people: boolean }) => void
  failureText: (errText: string) => string
  closeAndOpen: (workId: string) => void
}

/** Validation for the fields Create checks, in reading order. */
export function validateDraft(
  draft: NewFileDraft,
  deps: Pick<NewFileSaveDeps, 'parseDate'>,
): Array<[NewFileField, string]> {
  const errors: Array<[NewFileField, string]> = []
  if (draft.furtherPages.length >= PAGES_MAX) return [['file', t('pictures.tooMany', { count: PAGES_MAX })]]
  if (!draft.kind || ((ONE_FILE.has(draft.kind) || draft.kind === 'pictures') && !draft.pdf)) return [['file', SOURCE_MISSING()]]
  if (draft.kind === 'video' && !readVideo(draft.videoUrl)) {
    errors.push(['videoUrl', BAD_VIDEO_URL()])
  }
  if (draft.pdfMissing) errors.push(['itemFile', t('addSource.item.fileMissing')])
  const borrowed = draft.borrowedUntil.trim()
  if (draft.kind === 'paper' && borrowed && !deps.parseDate(borrowed)) errors.push(['borrowed', BAD_DATE()])
  if ((draft.kind === 'reference' || draft.kind === 'paper' || draft.kind === 'source' || draft.kind === 'library') && !draft.title.trim()) errors.push(['title', TITLE_MISSING()])
  if (!draft.folderCommitted) errors.push(['folder', FOLDER_NOT_PICKED()])
  // Like the Folder field: a typed person is a choice not yet made.
  if (draft.personSearch.trim()) errors.push(['people', PERSON_NOT_PICKED()])
  const videoPublished = draft.videoPublished.trim()
  if (draft.kind === 'video' && videoPublished && !deps.parseDate(videoPublished)) {
    errors.push(['videoDate', BAD_DATE()])
  }
  const pdfPublished = draft.pdfPublished.trim()
  if (draft.kind !== 'video' && pdfPublished && !deps.parseDate(pdfPublished)) {
    errors.push(['date', BAD_DATE()])
  }
  if (draft.kind === 'video' && !draft.playlistId && draft.playlistSearch.trim()) {
    errors.push(['playlist', PLAYLIST_NOT_PICKED()])
  }
  return errors
}

function thumbPageOf(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  // Whole page numbers only: "1.5" or "1e2" is not a page.
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) && n >= 1 ? n : null
}

function roleLink(role: DraftRole): RoleLink {
  return { person_id: role.person_id, role_type: role.role_type || 'Author', credit_name: role.credit_name || '' }
}

function newPeople(roles: readonly DraftRole[]): NewPerson[] {
  const people = new Map(roles.flatMap((role) => role.new_person ? [[role.person_id, role.new_person]] : []))
  return [...people.values()]
}

/** The new people of a PDF with their credits, for the server to create with the Work. */
function importedPeople(roles: readonly DraftRole[]): ProcessingNewPerson[] {
  return newPeople(roles).map(({ id, first_name, last_name }) => ({
    first_name,
    last_name,
    credits: roles.flatMap((role, position) => {
      const { person_id, role_type, credit_name } = roleLink(role)
      return person_id === id ? [{ position, role_type, credit_name }] : []
    }),
  }))
}

/**
 * Create File (#1036 NF-5).
 *
 * Every wait (a Person or tag still being created, the PDF read, the video
 * details, the request) can outlast the dialog. Each one re-checks the
 * opening it was pressed in, so a result never lands in a reopened form.
 */
export async function saveNewFile(deps: NewFileSaveDeps): Promise<void> {
  const { opening, stillOpening } = deps
  // The in-flight mark names the opening that owns it: a submit left over
  // from a closed form neither blocks this one nor releases its busy state.
  if (deps.inFlight() === opening) return
  const beginBusy = () => {
    deps.setInFlight(opening)
    deps.setBusy(true)
  }
  const endBusy = () => {
    if (deps.inFlight() === opening) deps.setInFlight(null)
    if (stillOpening()) deps.setBusy(false)
  }

  // A name typed a moment ago can still wait for the same-name question:
  // the Work is created with that person, or not at all.
  const pendingPerson = deps.pendingPerson()
  if (pendingPerson) {
    beginBusy()
    let added = false
    try {
      added = (await pendingPerson) === true
    } catch {
      added = false
    } finally {
      endBusy()
    }
    if (!stillOpening()) return
    if (!added) {
      deps.setPeopleError(PERSON_NOT_ADDED())
      deps.setStatus(NOTHING_SAVED())
      return
    }
  }
  // The same for a tag or playlist created from this form a moment ago.
  const pendingEnrichment = deps.pendingQuickCreates()
  if (pendingEnrichment.length) {
    beginBusy()
    let added = false
    try {
      added = (await Promise.all(pendingEnrichment)).every(Boolean)
    } finally {
      endBusy()
    }
    if (!stillOpening()) return
    if (!added) {
      deps.setStatus(ENRICHMENT_NOT_ADDED())
      return
    }
  }

  const draft = deps.readDraft()
  deps.clearErrors()
  const errors = validateDraft(draft, deps)
  if (errors.length) {
    errors.forEach(([field, message]) => deps.setFieldError(field, message))
    deps.focusField(errors[0][0])
    return
  }

  beginBusy()
  try {
    await createWork(deps, draft)
  } finally {
    endBusy()
  }
}

function refusalReason(error: PrksApiError, pdf: PdfOrigin): string {
  const ofSource = pdf instanceof SourcePdf ? sourceFailure(error, pdf.source) : null
  return ofSource?.() ?? processingErrorMessage(error, t('createForms.newFile.createFailed'))
}

function tellCreated(message: string, title: string, workId: string): void {
  showCreated(message, title, { label: t('addSource.large.open'), href: `#/works/${encodeURIComponent(workId)}` })
}

async function createWork(deps: NewFileSaveDeps, draft: NewFileDraft): Promise<void> {
  const { stillOpening } = deps
  const isVideo = draft.kind === 'video'
  const sourceUrl = (isVideo ? draft.videoUrl : draft.pdfSourceUrl).trim()
  let meta: VideoDetailsResult | null = null
  if (isVideo && sourceUrl) {
    meta = await deps.videoMeta(sourceUrl)
    // Discarded or reopened during the details fetch: void.
    if (!stillOpening()) return
  }
  const channel = isVideo ? draft.videoChannel.trim() : ''
  const publishedIso = isVideo
    ? deps.parseDate(draft.videoPublished.trim())
    : deps.parseDate(draft.pdfPublished.trim())
  const credited = draft.roles.filter((role) => role.person_id)
  const folderId = draft.folderId.trim()

  deps.setStatus('')

  const pdf = draft.kind && WITH_FILE.has(draft.kind) ? draft.pdf : null
  if (!pdf) {
    const shared = {
      status: draft.status,
      abstract: draft.abstract || '',
      year: draft.year || '',
      published_date: publishedIso || '',
      private_notes: draft.privateNotes || '',
      folder_id: folderId,
      roles: credited.map(roleLink),
    }
    const fields: DurableWorkFields = isVideo
      ? {
          ...shared,
          // Submitted before the preview filled Title: the fetched title, as
          // the input would now show it. A typed title always wins.
          title: draft.title.trim() ? draft.title : meta?.title ?? '',
          doc_type: draft.docType || 'online',
          author_text: channel || (meta?.author ?? ''),
          // A video is accessed now. The durable CREATE_WORK path stores
          // what it is given, so supply the date the HTTP path would set.
          urldate: deps.today(),
          thumb_url: meta?.picture_url ?? '',
          source: { kind: 'video', url: sourceUrl },
          playlist_id: draft.playlistId.trim(),
        }
      : {
          ...shared,
          title: draft.title,
          doc_type: draft.docType || 'article',
          author_text: '',
          playlist_id: '',
          ...(draft.player
            ? { urldate: deps.today(), thumb_url: draft.player.picture, source: { kind: 'video', url: draft.player.url } as const }
            : { urldate: '', thumb_url: '', source: null, source_url: sourceUrl }),
          ...Object.fromEntries(PUBLICATION_FIELDS.map((field) => [field, draft[field]])),
          ...(draft.kind === 'paper'
            ? { copy_kind: 'paper', copy_place: draft.copyPlace.trim(), borrowed_until: deps.parseDate(draft.borrowedUntil.trim()) }
            : {}),
        }
    const tags = draft.tags.filter((tag) => tag.id).map((tag) => ({ id: tag.id, name: tag.name || '' }))
    try {
      if (!stillOpening()) return
      if (draft.manifest && deps.offlineRefused(t('addSource.library.needsConnection'))) return
      const batch = await deps.createDurably(fields, tags, newPeople(credited))
      const newId = batch && batch.create && batch.create.entity_id
      // The entry exists now: its pages come also when the form was closed.
      if (newId && draft.manifest) {
        if (stillOpening()) deps.setStatus(t('addSource.library.getting'))
        const added = await deps.addLibraryPages(newId, draft.manifest)
        if (!added) showMessage(t('addSource.library.notAdded'))
      }
      if (!stillOpening()) return
      deps.closeAndOpen(newId || '')
    } catch (error) {
      // A failure for a form that is gone has no one to tell.
      if (!stillOpening()) return
      const errText = (error instanceof Error && error.message) || t('createForms.newFile.createFailed')
      deps.setStatus(deps.failureText(errText))
      if (isVideo && /url|address of a video/i.test(errText)) {
        deps.setFieldError('videoUrl', BAD_VIDEO_URL())
        deps.focusField('videoUrl')
      }
    }
    return
  }

  // PDF bytes have no offline Blob design: a PDF goes through Files for Processing online.
  if (deps.offlineRefused(PDF_NEEDS_CONNECTION())) return
  const roles = credited.filter((role) => !role.new_person).map(roleLink)
  const peopleReady = await deps.waitForPeople(roles.map((role) => role.person_id))
  if (!stillOpening()) return
  if (!peopleReady) {
    deps.setStatus(PEOPLE_STILL_SAVING())
    return
  }
  // The draft names only Tags the server has: a Tag quick-created a moment
  // ago may still be queued on this device.
  const tagIds = draft.tags.map((tag) => tag.id).filter(Boolean)
  if (tagIds.length && !(await deps.waitForTags(tagIds))) {
    if (stillOpening()) deps.setStatus(TAGS_STILL_SAVING())
    return
  }
  if (!stillOpening()) return

  const fill: ProcessingDraftFill = {
    title: draft.title,
    status_draft: draft.status,
    doc_type: draft.docType || 'article',
    abstract: draft.abstract,
    author_text: '',
    year: draft.year,
    published_date: publishedIso || '',
    source_url: sourceUrl,
    publisher: draft.publisher,
    location: draft.location,
    edition: draft.edition,
    journal: draft.journal,
    volume: draft.volume,
    issue: draft.issue,
    pages: draft.pages,
    isbn: draft.isbn,
    doi: draft.doi,
    private_notes: draft.privateNotes,
    thumb_page: thumbPageOf(draft.thumbPage),
    target_folder_id: folderId,
    roles,
    tags: tagIds.map((id) => ({ id })),
  }

  if (pdf instanceof SourcePdf) {
    const site = sourceOf(pdf.source)?.nameInText ?? ''
    deps.setStatus(pdf.size ? t('addSource.item.getting', { site, size: formatByteSize(pdf.size) }) : t('addSource.item.gettingUnknown', { site }))
  }
  const pictures = draft.kind === 'pictures' ? [pdf as File, ...draft.furtherPages] : []
  /** The form can be closed while a large file goes up, and a message tells the end. */
  const takesLong = [pdf, ...draft.furtherPages].some(({ size }) => size > LARGE_FILE_BYTES)
  let sent = 0
  let workId: string
  const keys = deps.uploadKeys(pdf)
  try {
    workId = await deps.createPdfWork(
      pdf, keys, fill, importedPeople(credited), draft.savedFrom,
      draft.furtherPages.map((file) => ({ file, keys: deps.uploadKeys(file) })),
      (number) => {
        sent = number
        if (pictures.length && stillOpening()) deps.setStatus(t('pictures.sending', { number, count: pictures.length }))
      },
    )
  } catch (error) {
    if (error instanceof SameFileInLibrary) {
      if (!stillOpening()) return dropPdfUpload(keys)
      deps.showSameFile(error.itemId, keys)
      deps.setStatus(t('addSource.item.sameFile'))
      return
    }
    if (error instanceof PdfCreatedWithOtherDetails) {
      deps.markCreated({ people: true })
      if (stillOpening()) deps.setStatus(PDF_CREATED_WITH_OTHER_DETAILS())
      else if (takesLong) tellCreated(t('addSource.large.otherDetails', { file: pdf.name }), pdf.name, error.workId)
      return
    }
    if (isAbortError(error)) {
      if (stillOpening()) deps.setStatus(t('addSource.large.stopped'))
      else if (takesLong) showMessage(t(sent > 1 ? 'addSource.large.stoppedPages' : 'addSource.large.stoppedFile', { file: pdf.name }))
      return
    }
    const refused = uploadWasRefused(error)
    // An unconfirmed import may have committed the Work.
    if (!refused) deps.markCreated({ people: credited.length > 0 })
    if (!stillOpening()) {
      if (takesLong) showMessage(refused ? t('addSource.large.notCreated', { file: pdf.name, reason: refusalReason(error, pdf) }) : t('addSource.large.unknown', { file: pdf.name }))
      return
    }
    // Each step repeats safely under this opening's upload key, so Create
    // pressed again finishes the same Work: a refusal says why, anything
    // else asks for that press.
    if (refused) {
      const wrong = pictureRefused(error) ? pictures[sent - 1] : null
      const reason = wrong ? t('pictures.refused', { name: wrong.name, reason: refusalReason(error, pdf) }) : refusalReason(error, pdf)
      deps.setStatus(pdfKeptAfter(error) ? `${/[.!?]$/.test(reason) ? reason : `${reason}.`} ${pictures.length ? t('pictures.kept') : PDF_KEPT()}` : deps.failureText(reason))
    } else {
      deps.setStatus(PDF_UNCONFIRMED())
    }
    const code = refused ? error.code : null
    if (code === 'FOLDER_NOT_FOUND') {
      deps.setFieldError('folder', FOLDER_GONE())
      deps.focusField('folder')
    } else if (code === 'PERSON_NOT_FOUND') {
      deps.setPeopleError(PERSON_GONE())
      deps.focusField('people')
    }
    return
  }
  deps.markCreated({ people: credited.length > 0 })
  if (stillOpening()) deps.closeAndOpen(workId)
  else if (takesLong) {
    const title = draft.title.trim() || pdf.name
    tellCreated(t('addSource.large.created', { target: title }), title, workId)
  }
}
