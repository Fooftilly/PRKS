<script setup lang="ts">
/**
 * New File (Work) create form (#1036).
 *
 * ModalHost renders it as the body of the `#work-modal` ModalDialog. The
 * footer content (status, Create File) is portalled into that dialog's own
 * sticky `#work-modal-footer`, outside the scrolling body. Text
 * fields are uncontrolled inputs, as in the other create forms: the dirty
 * snapshot and the shared widgets (doc-type menu, status segments, credit
 * picker) read and write them in the DOM.
 */
import { useResizeObserver } from '@vueuse/core'
import { VIDEO_DOC_TYPES } from '../../domain/work-format'
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, watch } from 'vue'
import { fieldValue, setFieldValue } from './dom'
import { useDialogLifecycle } from '../../modal/dialogs'
import { createSubmitKeyHandler } from './keyboard'
import NewFileFolder from './new-file/NewFileFolder.vue'
import NewFileIdentifier from './new-file/NewFileIdentifier.vue'
import NewFilePaper from './new-file/NewFilePaper.vue'
import NewFilePeople from './new-file/NewFilePeople.vue'
import NewFilePlaylist from './new-file/NewFilePlaylist.vue'
import NewFileSource from './new-file/NewFileSource.vue'
import NewFileTags from './new-file/NewFileTags.vue'
import { pdfDetails } from './new-file/pdf-details'
import MetadataLookup from '../work/MetadataLookup.vue'
import AlikeNotice from '../alike/AlikeNotice.vue'
import { namesIn } from '../add-by-identifier/add'
import LargeUploadRow from '../add-source/LargeUploadRow.vue'
import { largeUploadsOf } from '../add-source/large-uploads'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { giveNewFilePages } from '../pictures/library-pages'
import { sendToProcessing } from '../add-source/to-processing'
import { takeStart, type NewFileStart } from '../add-by-identifier/start'
import type { Identifier } from '../../domain/identifiers'
import { sourceOf, sourcePage } from '../../domain/sources'
import { rememberAlike } from '../alike/added'
import { useAlikeCheck } from '../alike/check'
import { defaultFolderId } from './new-file/folder'
import { loadList, runtime } from './new-file/runtime'
import { createWorkFromPdf, pdfUploadKeys } from '../../api/works-create'
import type { ProcessingItemPdf } from '../../api/processing-items'
import { newRequestId } from '../../api/request-id'
import { savedFrom } from '../../api/sources'
import type { PdfOrigin, PdfUploadKeys } from '../../api/works-create'
import type { LookupField, LookupResult } from '../../api/metadata-lookup'
import { animationsReduced } from '../../motion'
import { BAD_DATE, saveNewFile, type NewFileDraft, type NewFileField, type SourceKind } from './new-file/save'
import { createNewFileState, FIELD_CONTROL_IDS, NEW_FILE_STATE } from './new-file/state'

const state = createNewFileState()
provide(NEW_FILE_STATE, state)

const root = ref<HTMLElement | null>(null)
const source = ref<InstanceType<typeof NewFileSource> | null>(null)
const identifier = ref<InstanceType<typeof NewFileIdentifier> | null>(null)
const folder = ref<InstanceType<typeof NewFileFolder> | null>(null)
const paper = ref<InstanceType<typeof NewFilePaper> | null>(null)
const people = ref<InstanceType<typeof NewFilePeople> | null>(null)
const tags = ref<InstanceType<typeof NewFileTags> | null>(null)
const playlist = ref<InstanceType<typeof NewFilePlaylist> | null>(null)

const DISCLOSURES = ['work-upload-biblio-details', 'work-upload-more-details'] as const

const moreTitle = computed(() =>
  state.kind.value === 'video' ? t('createForms.newFile.moreVideo') : t('createForms.newFile.more'),
)

/** The dialog body shell: frozen while Create runs, so nothing can change what it sends. */
function shellBody(): HTMLElement | null {
  const el = root.value?.closest('.modal-body--scroll')
  return el instanceof HTMLElement ? el : null
}

// Mobile keyboards can shrink the scroll area after the field received focus.
// Only adjust the active form, and leave pinch zoom under the user's control.
useResizeObserver(shellBody, ([entry]) => {
  const active = document.activeElement
  if (!entry?.contentRect.height || !(active instanceof HTMLElement) || !root.value?.contains(active)) return
  if (Math.abs((window.visualViewport?.scale ?? 1) - 1) >= 0.02) return
  active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
})

function setBusy(on: boolean): void {
  state.busy.value = on
  const body = shellBody()
  if (!body) return
  if (on) {
    body.setAttribute('inert', '')
    body.setAttribute('aria-busy', 'true')
  } else {
    body.removeAttribute('inert')
    body.removeAttribute('aria-busy')
  }
}

/** A collapsed disclosure's body is inert, so Tab never lands out of sight. */
function syncDisclosureInert(): void {
  DISCLOSURES.forEach((id) => {
    const details = document.getElementById(id)
    const body = details?.querySelector('.work-upload-meta__details-body')
    if (!(details instanceof HTMLDetailsElement) || !body) return
    if (details.open) body.removeAttribute('inert')
    else body.setAttribute('inert', '')
  })
}

/** Collapsed disclosures say how much they hold, so nothing entered is silently out of sight. */
function refreshCounts(): void {
  const count = (id: string) => {
    const details = document.getElementById(id)
    if (!details) return 0
    let n = 0
    details.querySelectorAll<HTMLInputElement>('[data-prks-count]').forEach((el) => {
      if (el.closest('.hidden')) return
      const value = String(el.value || '').trim()
      if (!value) return
      const fallback = el.getAttribute('data-prks-count-default')
      if (fallback != null && value === fallback) return
      n += 1
    })
    return n
  }
  state.counts.biblio = count('work-upload-biblio-details')
  state.counts.more = count('work-upload-more-details')
  readLookupFields()
  lookForAlike()
}

const alike = useAlikeCheck()
/** The chosen PDF in Files for Processing, once it is up. */
let uploadedItem = ''
const sameFile = computed(() => alike.works.value.filter(work => work.match === 'file'))
const sameRecord = computed(() => alike.works.value.filter(work => work.match !== 'file'))
const withoutFile = computed(() => state.kind.value === 'reference' || state.kind.value === 'paper')
/** A file with the DOI or ISBN stands under the field that holds it. */
const sameIdentifier = computed(() => (withoutFile.value ? sameRecord.value.filter(work => work.match === 'same') : []))
const sameTitle = computed(() => sameRecord.value.filter(work => !sameIdentifier.value.includes(work)))

function lookForAlike(): void {
  if (state.busy.value) return
  const video = state.kind.value === 'video'
  const author = state.roles.value.find(role => role.role_type === 'Author')?.person_name
  const value = (id: string) => fieldValue(id).trim()
  alike.look({
    title: value('work-title'),
    author: author ?? (video ? value('work-video-channel') : ''),
    year: value('work-year') || (/\d{4}/.exec(value(video ? 'work-video-published-date' : 'work-date'))?.[0] ?? ''),
    doi: value('work-doi'),
    isbn: value('work-isbn'),
    doc_type: value('work-doc-type'),
    volume: value('work-volume'),
    issue: value('work-issue'),
    processing_item_id: uploadedItem,
    video_url: video ? value('work-video-url') : state.kind.value === 'source' ? itemAddress() : '',
  })
}

const describedItem = () => (state.kind.value === 'source' && typeof state.item.value === 'object' ? state.item.value : null)

/** The page of the item, or of the one part that is kept. */
function itemAddress(): string {
  const item = describedItem()
  if (!item) return ''
  const part = source.value?.keptPart(item)
  const rules = sourceOf(item.source)
  return part && rules ? sourcePage(rules, part.id) : item.url
}

let countFrame = 0
function scheduleCounts(): void {
  if (countFrame) return
  countFrame = window.requestAnimationFrame(() => {
    countFrame = 0
    refreshCounts()
  })
}

// Tags and the playlist also change without a form event (a quick-create
// settling): the section counts follow them.
watch([state.keep, state.part, state.item, () => state.tags.value, () => state.playlistId.value, () => state.roles.value], scheduleCounts)

/** Points at a field: the submit is over, and a control in a closed disclosure opens it first. */
function focusControl(el: HTMLElement | null): void {
  if (!el || typeof el.focus !== 'function') return
  setBusy(false)
  const details = el.closest('details.work-upload-meta__details')
  if (details instanceof HTMLDetailsElement && !details.open) {
    details.open = true
    syncDisclosureInert()
  }
  try {
    el.focus({ preventScroll: false })
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest', behavior: animationsReduced.value ? 'auto' : 'smooth' })
  } catch {
    el.focus()
  }
}

function focusField(field: NewFileField): void {
  focusControl(document.getElementById(FIELD_CONTROL_IDS[field]))
}

function parseDate(raw: string): string {
  const parse = runtime().prksParsePublishedDateInput
  return typeof parse === 'function' ? parse(raw) || '' : ''
}

/** Editing a date retracts its error; leaving it re-checks. */
type DateField = 'date' | 'videoDate' | 'borrowed'
function onDateInput(field: DateField): void {
  state.errors[field] = ''
}

function onDateBlur(field: DateField): void {
  const value = fieldValue(FIELD_CONTROL_IDS[field]).trim()
  if (value && !parseDate(value)) state.errors[field] = BAD_DATE()
}

/** The type of a file nobody chose one for. */
const defaultDocType = (kind = state.kind.value) => (kind === 'video' ? 'online' : kind === 'film' ? 'film' : kind === 'paper' || kind === 'ebook' ? 'book' : kind === 'sound' ? 'audio' : kind === 'library' ? 'archival' : kind === 'pictures' || kind === 'text' ? 'misc' : 'article')

function initDocTypeMenu(kind: SourceKind | null): void {
  const init = runtime().initPrksDocTypeMenu
  const current = fieldValue('work-doc-type').trim()
  const open = !current || current.toLowerCase() === 'online' || current === shownDefault
  shownDefault = defaultDocType(kind)
  const next = open ? shownDefault : current
  if (typeof init === 'function') init('work-doc-type', { selectedValue: next, first: kind === 'video' || kind === 'film' ? VIDEO_DOC_TYPES : [] })
  else setFieldValue('work-doc-type', next)
}

let shownDefault = 'article'

function onKindChanged(kind: SourceKind | null): void {
  initDocTypeMenu(kind)
  if (kind === 'video' && !fieldValue('work-video-urldate').trim()) {
    setFieldValue('work-video-urldate', t('createForms.newFile.today'))
  }
  void nextTick(refreshCounts)
}

function readDraft(): NewFileDraft {
  const item = describedItem()
  const { keep, sourcePdf, itemFile } = state
  const ofItem = keep.value === 'pdf' ? sourcePdf.value : keep.value === 'file' ? itemFile.value : null
  return {
    kind: state.kind.value,
    pdf: item ? ofItem : state.kind.value === 'pictures' ? state.pictures.value[0] ?? null : state.pdf.value,
    furtherPages: state.kind.value === 'pictures' ? state.pictures.value.slice(1) : [],
    savedFrom: item && keep.value === 'file' ? savedFrom(item) : null,
    pdfMissing: !!item && keep.value === 'file' && !itemFile.value,
    player: item && keep.value === 'player' ? { url: itemAddress(), picture: item.picture_url } : null,
    manifest: state.kind.value === 'library' && typeof state.library.value === 'object' ? state.library.value?.manifest_url ?? '' : '',
    title: fieldValue('work-title'),
    status: fieldValue('work-status') || 'Not Started',
    docType: fieldValue('work-doc-type') || 'article',
    abstract: fieldValue('work-abstract'),
    year: fieldValue('work-year'),
    folderId: fieldValue('work-folder-id'),
    folderCommitted: folder.value?.isCommitted() ?? false,
    personSearch: fieldValue('upload-person-search'),
    videoUrl: fieldValue('work-video-url'),
    videoChannel: fieldValue('work-video-channel'),
    videoPublished: fieldValue('work-video-published-date'),
    playlistId: state.playlistId.value,
    playlistSearch: fieldValue('work-video-playlist-search'),
    pdfSourceUrl: fieldValue('work-pdf-source-url'),
    pdfPublished: fieldValue('work-date'),
    thumbPage: state.kind.value === 'pdf' ? fieldValue('work-thumb-page') : '',
    privateNotes: fieldValue('work-private-notes'),
    publisher: fieldValue('work-publisher'),
    location: fieldValue('work-location'),
    edition: fieldValue('work-edition'),
    journal: fieldValue('work-journal'),
    volume: fieldValue('work-volume'),
    issue: fieldValue('work-issue'),
    pages: fieldValue('work-pages'),
    isbn: fieldValue('work-isbn'),
    doi: fieldValue('work-doi'),
    copyPlace: fieldValue('work-copy-place'),
    borrowedUntil: fieldValue('work-borrowed-until'),
    roles: state.roles.value.map((role) => ({ ...role })),
    tags: state.tags.value.map((tag) => ({ ...tag })),
  }
}

// One upload key per opening and PDF, so Create pressed again resumes the same upload.
const uploadKeys = pdfUploadKeys(newRequestId)
/** The same for each picture of a source: they are sent together. */
const pictureKeys = new WeakMap<File, ReturnType<typeof pdfUploadKeys>>()
function keysOf(opening: string, file: PdfOrigin): PdfUploadKeys {
  if (state.kind.value !== 'pictures' || !(file instanceof File)) return uploadKeys(opening, file)
  let keys = pictureKeys.get(file)
  if (!keys) pictureKeys.set(file, keys = pdfUploadKeys(newRequestId))
  return keys(opening, file)
}

/** The fields somebody typed in since the PDF was chosen: an emptied field stays empty. */
const typed = new Set<string>()

function onType(event: Event): void {
  if (event.target instanceof HTMLElement) typed.add(event.target.id)
}

/** The PDF fills only what is still empty; what somebody typed stays. */
function fillFromPdf(pdf: ProcessingItemPdf): void {
  state.pdfProblem.value = pdf.state === 'read' ? '' : pdf.state
  if (pdf.title && !typed.has('work-title') && source.value?.titleIsOpen()) {
    setFieldValue('work-title', pdf.title)
    state.fromPdf.title = true
  }
  if (pdf.year && !typed.has('work-year') && !fieldValue('work-year').trim()) {
    setFieldValue('work-year', pdf.year)
    state.fromPdf.year = true
  }
  if (pdf.doi && !typed.has('work-doi') && !fieldValue('work-doi').trim()) {
    setFieldValue('work-doi', pdf.doi)
    state.fromPdf.doi = pdf.doi
  }
  for (const field of ['isbn', 'publisher'] as const) {
    const id = `work-${field}`
    if (!pdf[field] || typed.has(id) || fieldValue(id).trim()) continue
    setFieldValue(id, pdf[field])
    state.fromPdf[field] = pdf[field]
  }
  const authors = namesIn(pdf.author_text)
  if (authors.length && !state.roles.value.length && !fieldValue('upload-person-search').trim()) {
    people.value?.addFound(authors)
    state.fromPdf.people = true
  }
  refreshCounts()
}

/** Why the server cannot take the chosen file. */
const noRoom = ref('')
/** The opening whose fields are complete and wait only for the server. */
const creatingFrom = ref('')
const goingUp = computed(() => largeUploadsOf([state.pdf.value, state.itemFile.value, ...state.pictures.value]))

const details = pdfDetails((pdf) => {
  if (state.busy.value || (state.kind.value !== 'pdf' && state.kind.value !== 'ebook')) return
  fillFromPdf(pdf)
}, (itemId) => {
  uploadedItem = itemId
  lookForAlike()
}, (why) => {
  noRoom.value = why
})

function onPdf(file: File | null): void {
  details.drop()
  noRoom.value = ''
  uploadedItem = ''
  if (state.fromPdf.title) setFieldValue('work-title', '')
  if (state.fromPdf.year) setFieldValue('work-year', '')
  if (state.fromPdf.doi) setFieldValue('work-doi', '')
  for (const field of ['isbn', 'publisher'] as const) {
    if (state.fromPdf[field] && fieldValue(`work-${field}`) === state.fromPdf[field]) setFieldValue(`work-${field}`, '')
  }
  if (state.fromPdf.people) people.value?.dropFound()
  state.clearFromPdf()
  typed.clear()
  if (file) details.start(file, uploadKeys(state.currentOpening(), file))
  lookForAlike()
}

/** The form's control for each field a lookup can answer. Authors become people. */
const LOOKUP_CONTROLS = {
  title: 'work-title', year: 'work-year', doc_type: 'work-doc-type', published_date: 'work-date', journal: 'work-journal',
  publisher: 'work-publisher', location: 'work-location', volume: 'work-volume', issue: 'work-issue', pages: 'work-pages',
  isbn: 'work-isbn', abstract: 'work-abstract',
} as const satisfies Partial<Record<LookupField, string>>
type FormLookupField = keyof typeof LOOKUP_CONTROLS
const FORM_LOOKUP_FIELDS = Object.keys(LOOKUP_CONTROLS) as FormLookupField[]
const LOOKUP_ACCEPTS: readonly LookupField[] = [...FORM_LOOKUP_FIELDS, 'author_text']
const lookupFields = reactive<Partial<Record<LookupField, string>>>({})

function readLookupFields(): void {
  if (!state.fromPdf.doi) return
  for (const field of FORM_LOOKUP_FIELDS) lookupFields[field] = fieldValue(LOOKUP_CONTROLS[field])
  lookupFields.author_text = state.roles.value.filter(role => role.role_type === 'Author').map(role => role.person_name).join('; ')
}
watch(() => state.roles.value, readLookupFields)

function writeFields(values: Partial<Record<keyof typeof FILLED_CONTROLS, string>>): void {
  for (const field of FILLED_FIELDS) {
    const value = values[field]
    if (value === undefined) continue
    if (field !== 'doc_type') setFieldValue(FILLED_CONTROLS[field], value)
    else if (runtime().initPrksDocTypeMenu) runtime().initPrksDocTypeMenu?.('work-doc-type', { selectedValue: value })
    else setFieldValue('work-doc-type', value)
  }
}

function applyLookup(values: Partial<Record<LookupField, string>>): void {
  writeFields(values)
  if (values.title !== undefined) state.fromPdf.title = false
  if (values.year !== undefined) state.fromPdf.year = false
  if (values.author_text !== undefined) {
    people.value?.dropFound()
    people.value?.addFound(namesIn(values.author_text))
    state.fromPdf.people = false
  }
  refreshCounts()
}

const LOOKUP_IDENTIFIERS = { doi: 'work-doi', isbn: 'work-isbn' } as const
const FILLED_CONTROLS = { ...LOOKUP_CONTROLS, edition: 'work-edition' } as const
const FILLED_FIELDS = Object.keys(FILLED_CONTROLS) as Array<keyof typeof FILLED_CONTROLS>
/** What the last look-up wrote, by field. */
let filled: Partial<Record<keyof typeof FILLED_CONTROLS, string>> = {}

/** Replaces what an earlier look-up wrote and fills what is empty; what somebody typed stays. */
function fillFromLookup(fields: Partial<LookupResult['fields']>): void {
  const values: typeof filled = {}
  for (const field of FILLED_FIELDS) {
    const now = fieldValue(FILLED_CONTROLS[field]).trim()
    const isOpen = !now || now === (filled[field] ?? (field === 'doc_type' ? defaultDocType() : undefined))
    if (!isOpen) continue
    const value = fields[field] || (field === 'doc_type' ? defaultDocType() : '')
    if (value === now) continue
    values[field] = value
  }
  filled = { ...filled, ...values }
  writeFields(values)
  people.value?.dropFound()
  const authors = namesIn(fields.author_text || '')
  // An author whose role or credit was changed is still of the look-up; a person picked by hand is not.
  if (authors.length && state.roles.value.every((role) => role.found === false)) people.value?.addFound(authors)
  refreshCounts()
}

function onItem(fields: Record<string, string> | null): void {
  details.drop()
  uploadedItem = ''
  fillFromLookup(fields ?? {})
  const before = ownIdentifiers
  ownIdentifiers = {}
  for (const kind of ['doi', 'isbn'] as const) {
    const value = fields?.[kind] ?? ''
    const now = fieldValue(LOOKUP_IDENTIFIERS[kind])
    if (!now || now === before[kind]) setFieldValue(LOOKUP_IDENTIFIERS[kind], value)
    if (value) ownIdentifiers[kind] = value
  }
  state.errors.title = ''
  refreshCounts()
}

function onItemTitle(title: string): void {
  const now = fieldValue('work-title').trim()
  if (title === now || (now && now !== filled.title)) return
  filled.title = title
  setFieldValue('work-title', title)
  state.errors.title = ''
}

/** The DOI and ISBN that came from the source field or its look-up. */
let ownIdentifiers: Partial<Record<Identifier['kind'], string>> = {}

let lookUps = 0

function onIdentifier(next: Identifier | null): void {
  lookUps += 1
  fillFromLookup({})
  for (const kind of ['doi', 'isbn'] as const) {
    const id = LOOKUP_IDENTIFIERS[kind]
    if (next?.kind === kind) setFieldValue(id, next.value)
    else if (fieldValue(id) === ownIdentifiers[kind]) setFieldValue(id, '')
  }
  ownIdentifiers = next ? { [next.kind]: next.value } : {}
  refreshCounts()
}

function onSourceIdentifier(next: Identifier): void {
  identifier.value?.set(next.value)
  void identifier.value?.lookUp()
}

/** They wait in Files for Processing with the Folder that is chosen here. */
async function onFiles(files: File[]): Promise<void> {
  const opening = state.currentOpening()
  if (window.prksModalHasUnsavedChanges?.('work-modal')) {
    const confirmed = await window.prksConfirmDestructive?.({
      title: t('addSource.leave.title'), message: t('addSource.leave.message'), confirmLabel: t('addSource.leave.confirm'),
    })
    if (!confirmed || !state.isOpening(opening)) return
  }
  void sendToProcessing(files, fieldValue('work-folder-id').trim())
  runtime().closeModals?.()
}

function onFound(result: LookupResult): void {
  lookUps += 1
  fillFromLookup(result.fields)
  if (result.fields.doi && !fieldValue('work-doi').trim()) {
    setFieldValue('work-doi', result.fields.doi)
    ownIdentifiers.doi = result.fields.doi
  }
  state.errors.title = ''
}

async function onSave(): Promise<void> {
  if (state.busy.value || state.item.value === 'asking' || state.library.value === 'asking' || state.triesFilm.value) return
  details.hold()
  const opening = state.currentOpening()
  const w = runtime()
  try {
    await saveNewFile({
      opening,
      stillOpening: () => state.isOpening(opening),
      inFlight: state.getInFlight,
      setInFlight: state.setInFlight,
      setBusy,
      pendingPerson: () => state.pendingPerson(opening),
      pendingQuickCreates: () => state.pendingQuickCreates(opening),
      readDraft,
      clearErrors: () => {
        state.clearErrors()
      },
      setFieldError: (field, message) => {
        state.errors[field] = message
      },
      focusField,
      setPeopleError: (message) => {
        state.peopleError.value = message
      },
      setStatus: (message) => {
        state.status.value = message
      },
      parseDate,
      videoMeta: (url) => source.value?.previewVideo(url) ?? Promise.resolve(null),
      today: () => new Date().toISOString().slice(0, 10),
      createDurably: (fields, selectedTags, newPeople) => {
        if (typeof w.prksCreateWorkDurably !== 'function') return Promise.reject(new Error(t('createForms.newFile.createFailed')))
        return w.prksCreateWorkDurably(fields, { tags: selectedTags, people: newPeople })
      },
      offlineRefused: (message) => w.prksOfflineGuardMutation?.(message) === true,
      waitForPeople: (ids) => (typeof w.prksWaitForPeopleOnServer === 'function' ? w.prksWaitForPeopleOnServer(ids) : Promise.resolve(true)),
      waitForTags: (ids) => (typeof w.prksWaitForTagsOnServer === 'function' ? w.prksWaitForTagsOnServer(ids) : Promise.resolve(true)),
      addLibraryPages: giveNewFilePages,
      uploadKeys: (file: PdfOrigin) => keysOf(opening, file),
      createPdfWork: (...sent) => {
        creatingFrom.value = opening
        return createWorkFromPdf(...sent)
      },
      showSameFile: (itemId, keys) => {
        details.keep(keys)
        uploadedItem = itemId
        setBusy(false)
        lookForAlike()
      },
      markCreated: (changes) => {
        if (changes.people) {
          // The create can link people in the same request, bypassing
          // POST /api/roles, so People and Person Groups owe a refresh.
          w.prksMarkPersonGroupsDomainChanged?.()
          w.prksMarkPeopleDomainChanged?.()
        }
        // A new Work enters the catalog and Recently added (not Recent), and
        // every new Work is filed into a Folder.
        w.prksMarkWorksBrowseChanged?.()
        w.prksMarkRecentlyAddedChanged?.()
        w.prksMarkFoldersDomainChanged?.()
      },
      failureText: (errText) =>
        typeof w.prksWorkCreateFailureText === 'function' ? w.prksWorkCreateFailureText(errText) : errText,
      closeAndOpen: (workId) => {
        rememberAlike(workId, alike.works.value)
        w.closeModals?.()
        if (workId && typeof w.prksNavigate === 'function') w.prksNavigate(`#/works/${encodeURIComponent(workId)}`)
      },
    })
  } finally {
    if (creatingFrom.value === opening) creatingFrom.value = ''
    details.release()
  }
}

const onKeydown = createSubmitKeyHandler(['work-title'], () => void onSave())

function resetFields(): void {
  ;[
    'work-title',
    'work-year',
    'work-date',
    'work-publisher',
    'work-location',
    'work-edition',
    'work-journal',
    'work-volume',
    'work-issue',
    'work-pages',
    'work-isbn',
    'work-doi',
    'work-thumb-page',
    'work-private-notes',
    'work-video-published-date',
    'work-pdf-source-url',
    'work-abstract',
    'work-doc-type',
  ].forEach((id) => setFieldValue(id, ''))
  if (fieldValue('work-status') !== 'Not Started') {
    const notStarted = document.querySelector<HTMLElement>(
      '#work-modal .prks-segmented--status .prks-segmented__btn[data-value="Not Started"]',
    )
    if (notStarted) notStarted.click()
    else setFieldValue('work-status', 'Not Started')
  }
  DISCLOSURES.forEach((id) => {
    const details = document.getElementById(id)
    if (details instanceof HTMLDetailsElement) details.open = false
  })
  syncDisclosureInert()
}

/**
 * `openModal` for New File: a blank form, then the catalogues, then the
 * default Folder for the focused pane. Resolves once the dialog may thaw.
 */
async function prepare(stillOpening: () => boolean): Promise<void> {
  state.reset()
  resetFields()
  source.value?.reset()
  noRoom.value = ''
  filled = {}
  ownIdentifiers = {}
  identifier.value?.set('')
  paper.value?.reset()
  people.value?.reset()
  tags.value?.reset()
  playlist.value?.reset()
  folder.value?.reset()
  folder.value?.applyFolder('')
  setBusy(false)
  const w = runtime()
  const [persons, folders] = await Promise.all([loadList(async () => (await w.prksOfflinePeopleFetch?.())?.value ?? await w.fetchPersons?.() ?? null), loadList(w.fetchFolders)])
  if (!stillOpening()) return
  state.persons.value = persons
  state.folders.value = folders
  // The shared person lookups (credit names) read this list;
  // one setter keeps the classic catalogue and its window alias together.
  if (typeof w.prksSetPersonCatalogue === 'function') w.prksSetPersonCatalogue(persons)
  else w.allPersons = persons
  folder.value?.applyFolder(defaultFolderId(w, window.location.hash))
  startWith(takeStart())
  syncDisclosureInert()
  state.clearErrors()
  setBusy(false)
  refreshCounts()
}

function startWith(start: NewFileStart | null): void {
  if (!start) return
  if (start.folderId !== undefined) folder.value?.applyFolder(start.folderId)
  if (start.onPaper) source.value?.setKind('paper')
  if (start.identifier) {
    source.value?.setKind('reference')
    identifier.value?.set(start.identifier)
  }
  if (start.files) source.value?.takeFiles(start.files)
}

function focusInitial(): void {
  focusControl(source.value?.initialControl() ?? null)
}

/** Escape's inner layer: an open result list or the camera closes before the dialog. */
function closeOpenList(): boolean {
  return [identifier.value, folder.value, people.value, tags.value, playlist.value].some((part) => part?.close() === true)
}

onMounted(() => {
  syncDisclosureInert()
})

onBeforeUnmount(() => {
  if (countFrame) window.cancelAnimationFrame(countFrame)
})

// The dialog stays inert until the catalogues and the default Folder load.
useDialogLifecycle({
  opened: (opening) => prepare(opening.isCurrent),
  focusInitial,
  closed: () => {
    source.value?.stop()
    details.drop()
    uploadedItem = ''
    alike.drop()
    identifier.value?.drop()
  },
  goesOn: () => creatingFrom.value !== '' && state.isOpening(creatingFrom.value) && goingUp.value.length > 0,
  dismissInnerLayer: closeOpenList,
})
</script>

<template>
  <div
    ref="root"
    class="upload-grid form-pane"
    :data-prks-create-in-flight="state.inFlight.value ?? undefined"
    @keydown="onKeydown"
    @input="onType($event); scheduleCounts()"
    @change="scheduleCounts"
    @click="scheduleCounts"
  >
    <NewFileSource ref="source" :focus-control="focusControl" :on-kind-changed="onKindChanged" :on-autofilled="scheduleCounts" :on-pdf="onPdf" :on-identifier-gone="() => identifier?.set('')" :on-identifier="onSourceIdentifier" :on-item="onItem" :on-item-title="onItemTitle" :look-ups="() => lookUps" :on-files="onFiles">
      <template #upload>
        <template v-if="!state.busy.value">
          <LargeUploadRow v-for="upload in goingUp" :key="upload.key" :upload="upload" :unnamed="state.kind.value !== 'pictures'" />
        </template>
        <PrksInlineMessage v-if="noRoom" tone="error" status data-new-file-no-room>{{ noRoom }}</PrksInlineMessage>
      </template>
      <template #file-note><AlikeNotice :works="sameFile" /></template>
      <template #identifier>
        <NewFileIdentifier ref="identifier" :book="state.kind.value === 'paper'" :disabled="state.busy.value" @changed="onIdentifier" @found="onFound" @known="alike.show" />
        <AlikeNotice :works="sameIdentifier" />
        <NewFilePaper v-if="state.kind.value === 'paper'" ref="paper" :disabled="state.busy.value" :on-date-left="() => onDateBlur('borrowed')" />
      </template>
    </NewFileSource>

    <section v-show="state.kind.value" class="prks-create-section" aria-labelledby="work-create-basic-heading">
      <h4 id="work-create-basic-heading" class="prks-create-section__title">{{ t('createForms.newFile.basic') }}</h4>

      <div class="prks-field">
        <label for="work-title">{{ t('createForms.newFile.title') }}</label>
        <input id="work-title" type="text" :placeholder="t('createForms.newFile.titlePlaceholder')" autocomplete="off" aria-describedby="work-title-from-pdf work-title-error" @input="state.fromPdf.title = false; state.errors.title = ''" :aria-required="withoutFile || state.kind.value === 'source' || state.kind.value === 'library' ? 'true' : undefined" :aria-invalid="state.errors.title ? 'true' : undefined">
        <p v-if="state.fromPdf.title" id="work-title-from-pdf" class="prks-field__help" data-from-pdf="title">{{ t(state.kind.value === 'ebook' ? 'common.fromBook' : 'common.fromPdf') }}</p>
        <p id="work-title-error" class="folder-field-error" :class="{ hidden: !state.errors.title }" data-prks-field-error="work-title" role="alert">{{ state.errors.title }}</p>
        <AlikeNotice :works="sameTitle" />
      </div>

      <div v-if="state.fromPdf.doi" class="prks-field" data-from-pdf="doi">
        <p class="prks-field__help">{{ t(state.kind.value === 'ebook' ? 'createForms.newFile.doiInBook' : 'createForms.newFile.doiInPdf', { doi: state.fromPdf.doi }) }}</p>
        <MetadataLookup kind="doi" :value="state.fromPdf.doi" :current="lookupFields" :accepts="LOOKUP_ACCEPTS" :disabled="state.busy.value" id-prefix="work-create" @apply="applyLookup" />
      </div>

      <NewFileFolder ref="folder" />

      <div class="form-grid-2 prks-create-grid new-file-classification">
        <div class="prks-field">
          <label id="work-doc-type-label" for="work-doc-type-trigger">{{ t('createForms.newFile.docType') }}</label>
          <div class="prks-doc-type-menu combobox-container">
            <input id="work-doc-type" type="hidden" value="article">
            <button id="work-doc-type-trigger" type="button" class="prks-doc-type-menu__trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="work-doc-type-listbox" aria-labelledby="work-doc-type-label work-doc-type-value">
              <span id="work-doc-type-value" class="prks-doc-type-menu__label">{{ t('createForms.newFile.docTypeDefault') }}</span>
              <span class="prks-doc-type-menu__caret"><i data-lucide="chevron-down" class="prks-icon" aria-hidden="true"></i></span>
            </button>
            <div id="work-doc-type-listbox" class="prks-doc-type-menu__panel hidden" role="listbox" aria-labelledby="work-doc-type-label"></div>
          </div>
        </div>
        <div class="prks-field">
          <label for="work-year">{{ t('createForms.newFile.year') }}</label>
          <input id="work-year" type="text" placeholder="1950" autocomplete="off" aria-describedby="work-year-from-pdf" @input="state.fromPdf.year = false">
          <p v-if="state.fromPdf.year" id="work-year-from-pdf" class="prks-field__help" data-from-pdf="year">{{ t(state.kind.value === 'ebook' ? 'common.fromBook' : 'common.fromPdf') }}</p>
        </div>
      </div>

      <NewFilePeople ref="people" />
    </section>

    <details v-show="state.kind.value" id="work-upload-biblio-details" class="work-upload-meta__details" @toggle="syncDisclosureInert">
      <summary class="work-upload-meta__summary">
        <span class="work-upload-meta__summary-chevron" aria-hidden="true"></span>
        <span class="work-upload-meta__summary-text">
          <span class="work-upload-meta__summary-title-row">
            <span class="work-upload-meta__summary-title">{{ t('createForms.newFile.publication') }}</span>
            <span class="work-upload-meta__summary-optional">{{ t('createForms.newFile.optional') }}</span>
            <span class="work-upload-meta__summary-count" data-prks-count-for="work-upload-biblio-details" :hidden="!state.counts.biblio">{{ state.counts.biblio ? t('common.countSet', { count: state.counts.biblio }) : '' }}</span>
            <button type="button" class="prks-hint-btn work-upload-meta__hint-btn" data-prks-hint-type="upload-biblio-details" :aria-label="t('createForms.newFile.publicationHint')" aria-expanded="false" aria-controls="prks-hint-popover">?</button>
          </span>
        </span>
      </summary>
      <div class="work-upload-meta__details-body form-pane form-pane--tight" inert>
        <div id="work-upload-pdf-only-meta" class="prks-create-details-grid" :class="{ hidden: state.kind.value === 'video' }">
          <div class="form-grid-2 prks-create-grid">
            <div id="work-upload-published-date-col" class="prks-field">
              <label for="work-date">{{ t('createForms.newFile.publishedDate') }}</label>
              <input
                id="work-date"
                type="text"
                :placeholder="t('createForms.newFile.datePlaceholder')"
                inputmode="numeric"
                autocomplete="off"
                data-prks-count
                aria-describedby="work-date-error"
                :aria-invalid="state.errors.date ? 'true' : undefined"
                @input="onDateInput('date')"
                @blur="onDateBlur('date')"
              >
              <p id="work-date-error" class="folder-field-error" :class="{ hidden: !state.errors.date }" data-prks-field-error="work-date" role="alert">{{ state.errors.date }}</p>
            </div>
            <div class="prks-field">
              <label for="work-edition">{{ t('createForms.newFile.edition') }}</label>
              <input id="work-edition" type="text" :placeholder="t('createForms.newFile.editionPlaceholder')" autocomplete="off" data-prks-count>
            </div>
          </div>
          <!-- The address of a player is the one it plays. -->
          <div id="work-pdf-source-url-row" class="prks-field" :class="{ hidden: state.kind.value === 'source' && state.keep.value === 'player' }">
            <label for="work-pdf-source-url">{{ t('createForms.newFile.sourceUrl') }}</label>
            <input id="work-pdf-source-url" type="url" :placeholder="t('createForms.newFile.sourceUrlPlaceholder')" autocomplete="off" data-prks-count aria-describedby="work-pdf-source-url-hint">
            <p id="work-pdf-source-url-hint" class="meta-row meta-row--hint meta-row--compact">{{ t('createForms.newFile.sourceUrlHint') }}</p>
          </div>
          <div class="form-grid-2 prks-create-grid">
            <div class="prks-field">
              <label for="work-publisher">{{ t('createForms.newFile.publisher') }}</label>
              <input id="work-publisher" type="text" autocomplete="off" data-prks-count>
            </div>
            <div class="prks-field">
              <label for="work-location">{{ t('createForms.newFile.location') }}</label>
              <input id="work-location" type="text" autocomplete="off" :placeholder="t('createForms.newFile.locationPlaceholder')" data-prks-count>
            </div>
          </div>
          <div class="prks-field">
            <label for="work-journal">{{ t('createForms.newFile.journal') }}</label>
            <input id="work-journal" type="text" autocomplete="off" data-prks-count>
          </div>
          <div class="form-grid-2 prks-create-grid">
            <div class="prks-field"><label for="work-volume">{{ t('createForms.newFile.volume') }}</label><input id="work-volume" type="text" autocomplete="off" data-prks-count></div>
            <div class="prks-field"><label for="work-issue">{{ t('createForms.newFile.issue') }}</label><input id="work-issue" type="text" autocomplete="off" data-prks-count></div>
          </div>
          <div class="form-grid-2 prks-create-grid">
            <div class="prks-field"><label for="work-pages">{{ t('createForms.newFile.pages') }}</label><input id="work-pages" type="text" autocomplete="off" data-prks-count></div>
            <div class="prks-field"><label for="work-isbn">{{ t('createForms.newFile.isbn') }}</label><input id="work-isbn" type="text" autocomplete="off" data-prks-count></div>
          </div>
          <div class="form-grid-2 prks-create-grid">
            <div class="prks-field"><label for="work-doi">{{ t('createForms.newFile.doi') }}</label><input id="work-doi" type="text" autocomplete="off" data-prks-count @input="state.fromPdf.doi = ''"></div>
            <div class="prks-field" :class="{ hidden: state.kind.value !== 'pdf' }"><label for="work-thumb-page">{{ t('createForms.newFile.thumbPage') }}</label><input id="work-thumb-page" type="number" min="1" step="1" inputmode="numeric" placeholder="1" autocomplete="off" data-prks-count></div>
          </div>
        </div>
        <div id="work-upload-video-only-meta" class="prks-create-details-grid" :class="{ hidden: state.kind.value !== 'video' }">
          <div class="form-grid-2 prks-create-grid">
            <div class="prks-field">
              <label for="work-video-channel">{{ t('createForms.newFile.channel') }}</label>
              <input id="work-video-channel" type="text" :placeholder="t('createForms.newFile.channelPlaceholder')" autocomplete="off" data-prks-count>
            </div>
            <div class="prks-field">
              <label for="work-video-published-date">{{ t('createForms.newFile.videoDate') }}</label>
              <input
                id="work-video-published-date"
                type="text"
                :placeholder="t('createForms.newFile.datePlaceholder')"
                inputmode="numeric"
                autocomplete="off"
                data-prks-count
                aria-describedby="work-video-published-date-error"
                :aria-invalid="state.errors.videoDate ? 'true' : undefined"
                @input="onDateInput('videoDate')"
                @blur="onDateBlur('videoDate')"
              >
              <p id="work-video-published-date-error" class="folder-field-error" :class="{ hidden: !state.errors.videoDate }" data-prks-field-error="work-video-published-date" role="alert">{{ state.errors.videoDate }}</p>
            </div>
          </div>
          <div class="prks-field">
            <label for="work-video-urldate">{{ t('createForms.newFile.urldate') }}</label>
            <input id="work-video-urldate" type="text" :placeholder="t('createForms.newFile.today')" disabled aria-describedby="work-video-urldate-hint">
            <I18nText id="work-video-urldate-hint" tag="p" class="meta-row meta-row--hint meta-row--compact" keypath="createForms.newFile.urldateHint"><template #online><code>@online</code></template><template #url><code>url</code></template><template #urldate><code>urldate</code></template></I18nText>
          </div>
        </div>
      </div>
    </details>

    <details v-show="state.kind.value" id="work-upload-more-details" class="work-upload-meta__details" @toggle="syncDisclosureInert">
      <summary class="work-upload-meta__summary">
        <span class="work-upload-meta__summary-chevron" aria-hidden="true"></span>
        <span class="work-upload-meta__summary-text">
          <span class="work-upload-meta__summary-title-row">
            <span id="work-upload-more-title" class="work-upload-meta__summary-title">{{ moreTitle }}</span>
            <span class="work-upload-meta__summary-optional">{{ t('createForms.newFile.optional') }}</span>
            <span class="work-upload-meta__summary-count" data-prks-count-for="work-upload-more-details" :hidden="!state.counts.more">{{ state.counts.more ? t('common.countSet', { count: state.counts.more }) : '' }}</span>
          </span>
        </span>
      </summary>
      <div class="work-upload-meta__details-body form-pane form-pane--tight" inert>
        <NewFilePlaylist ref="playlist" />
        <NewFileTags ref="tags" />

        <div class="prks-work-upload-status-field">
          <label for="work-status">{{ t('createForms.newFile.status') }}</label>
          <div class="prks-segmented-wrap prks-segmented-wrap--status-row">
            <input id="work-status" type="hidden" value="Not Started" data-prks-count data-prks-count-default="Not Started">
            <div class="prks-segmented prks-segmented--status prks-segmented--single-row" role="radiogroup" :aria-label="t('createForms.newFile.statusGroup')">
              <button type="button" class="prks-segmented__btn prks-segmented__btn--active" data-value="Not Started" aria-checked="true" tabindex="0" role="radio"><span class="prks-segmented__btn-icon"><i data-lucide="circle" class="prks-icon prks-icon--sm" aria-hidden="true"></i></span><span class="prks-segmented__btn-label">{{ t('common.workStatus.notStarted') }}</span></button>
              <button type="button" class="prks-segmented__btn" data-value="Planned" aria-checked="false" tabindex="-1" role="radio"><span class="prks-segmented__btn-icon"><i data-lucide="clipboard-list" class="prks-icon prks-icon--sm" aria-hidden="true"></i></span><span class="prks-segmented__btn-label">{{ t('common.workStatus.planned') }}</span></button>
              <button type="button" class="prks-segmented__btn" data-value="In Progress" aria-checked="false" tabindex="-1" role="radio"><span class="prks-segmented__btn-icon"><i data-lucide="play" class="prks-icon prks-icon--sm" aria-hidden="true"></i></span><span class="prks-segmented__btn-label">{{ t('common.workStatus.inProgress') }}</span></button>
              <button type="button" class="prks-segmented__btn" data-value="Completed" aria-checked="false" tabindex="-1" role="radio"><span class="prks-segmented__btn-icon"><i data-lucide="check" class="prks-icon prks-icon--sm" aria-hidden="true"></i></span><span class="prks-segmented__btn-label">{{ t('common.workStatus.completed') }}</span></button>
              <button type="button" class="prks-segmented__btn" data-value="Paused" aria-checked="false" tabindex="-1" role="radio"><span class="prks-segmented__btn-icon"><i data-lucide="pause" class="prks-icon prks-icon--sm" aria-hidden="true"></i></span><span class="prks-segmented__btn-label">{{ t('common.workStatus.paused') }}</span></button>
            </div>
          </div>
        </div>

        <div class="prks-field">
          <label for="work-private-notes">{{ t('createForms.newFile.privateNotes') }}</label>
          <textarea id="work-private-notes" class="textarea-sm" :placeholder="t('createForms.newFile.privateNotesPlaceholder')" data-prks-count></textarea>
        </div>

        <div class="prks-field">
          <label for="work-abstract">{{ t('createForms.newFile.abstract') }}</label>
          <textarea id="work-abstract" class="textarea-lg textarea-flex" :placeholder="t('createForms.newFile.abstractPlaceholder')" data-prks-count></textarea>
        </div>
      </div>
    </details>
  </div>

  <Teleport defer to="#work-modal-footer">
    <!-- The form is inert while Create runs. -->
    <div v-if="state.busy.value && goingUp.length" class="new-file-going-up">
      <LargeUploadRow v-for="upload in goingUp" :key="upload.key" :upload="upload" :unnamed="state.kind.value !== 'pictures'" />
      <p v-if="creatingFrom" class="prks-field__help" role="status">{{ t('addSource.large.closeForm') }}</p>
    </div>
    <p id="upload-status-msg" class="upload-status" :class="{ hidden: !state.status.value, 'upload-status--working': state.busy.value }" role="status">{{ state.status.value }}</p>
    <!--
      Native button on purpose, like New Folder Save. PrksButton ignores a
      click while its last rendered busy prop is still set, and a same-turn
      reopen-and-save must reach the opening-scoped gate in saveNewFile.
    -->
    <button
      v-show="state.kind.value"
      id="save-work-btn"
      type="button"
      class="prks-btn prks-btn--primary"
      :title="t('createForms.newFile.saveTitle')"
      aria-keyshortcuts="Control+Enter Meta+Enter"
      :disabled="state.busy.value || state.item.value === 'asking' || state.library.value === 'asking' || state.triesFilm.value"
      :aria-busy="state.busy.value ? 'true' : 'false'"
      @click="onSave"
      @keydown="onKeydown"
    >{{ state.busy.value ? t('createForms.newFile.creating') : t('createForms.newFile.save') }}</button>
  </Teleport>
</template>
