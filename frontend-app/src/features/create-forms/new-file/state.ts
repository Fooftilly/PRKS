import { inject, reactive, ref, shallowRef, type InjectionKey } from 'vue'
import type { NewPerson } from '../person-options'
import type { NewFileField, SourceKind } from './save'
import type { ArchiveItem, ArchivePdf } from '../../../api/archive-item'
import type { LibrarySource } from '../../../api/pictures'
import type { VideoDetailsResult } from '../../../api/video-details'
import type { FolderRow, PersonRow, RoleLink } from './runtime'

export interface UploadRole extends RoleLink {
  /** The name shown on this file: the credit, else the profile name. */
  person_name: string
  profile_name: string
  /** Set while the person exists in this form only. */
  new_person?: NewPerson
  /** Set while the row stands as the PDF or a lookup gave it. */
  found?: boolean
}

/** What somebody keeps of an item of the Internet Archive. */
export type ArchiveKeep = 'pdf' | 'player' | 'entry'

export interface UploadTag {
  id: string
  name: string
}

export const FIELD_CONTROL_IDS: Record<NewFileField, string> = {
  file: 'upload-drop-zone',
  videoUrl: 'work-video-url',
  title: 'work-title',
  folder: 'work-folder-search',
  people: 'upload-person-search',
  date: 'work-date',
  videoDate: 'work-video-published-date',
  playlist: 'work-video-playlist-search',
  borrowed: 'work-borrowed-until',
}

/** A quick-create started from one opening of the dialog. */
interface QuickCreate {
  opening: string
  done: Promise<boolean>
}

/**
 * New File's own state for one dialog. Text fields stay uncontrolled DOM
 * inputs (the dirty snapshot and the E2E harness read them there); this holds
 * what the classic module kept in globals.
 */
export function createNewFileState() {
  /** Null until a source is given. */
  const kind = ref<SourceKind | null>(null)
  /** Catalogues loaded when the dialog opens. */
  const folders = shallowRef<FolderRow[]>([])
  const persons = shallowRef<PersonRow[]>([])
  const pdf = shallowRef<File | null>(null)
  /** The pages of a source of pictures, in their order. */
  const pictures = shallowRef<File[]>([])
  const roles = ref<UploadRole[]>([])
  const tags = ref<UploadTag[]>([])
  const errors = reactive<Record<NewFileField, string>>({
    file: '',
    videoUrl: '',
    title: '',
    folder: '',
    people: '',
    date: '',
    videoDate: '',
    playlist: '',
    borrowed: '',
  })
  const peopleError = ref('')
  const status = ref('')
  const busy = ref(false)
  const folderDefault = ref(false)
  const playlistId = ref('')
  /** What the site says about the video, `asking` while it is asked, `silent` when it says nothing. */
  const videoMeta = shallowRef<VideoDetailsResult | 'asking' | 'silent' | null>(null)
  /** The item of the Internet Archive, `asking` while it is asked, or why there is none. */
  const archive = shallowRef<ArchiveItem | 'asking' | 'missing' | 'silent' | null>(null)
  /** A source at a library, `asking` while the library is asked, or why there is none. */
  const library = shallowRef<LibrarySource | 'asking' | 'missing' | 'several' | 'silent' | null>(null)
  const keep = ref<ArchiveKeep>('entry')
  const archivePdf = shallowRef<ArchivePdf | null>(null)
  /** The address of one recording of the item, or '' for all of it. */
  const recording = ref('')
  /** Whether the browser still tries the chosen video. */
  const triesFilm = ref(false)
  const counts = reactive({ biblio: 0, more: 0 })
  /** The People row whose "Name on file" editor is open, or -1. */
  const creditIdx = ref(-1)
  /** People search is held while a typed name waits for the same-name question. */
  const personLocked = ref(false)
  /** The opening whose Create is running, if any (reflected for the E2E harness). */
  const inFlight = ref<string | null>(null)

  /** Fields that hold what the PDF says, until somebody edits them. */
  const fromPdf = reactive({ title: false, year: false, people: false, doi: '', isbn: '', publisher: '' })
  /** Why the chosen PDF says nothing. */
  const pdfProblem = ref<'protected' | 'unreadable' | ''>('')

  let lastPreviewUrl = ''
  let previewSeq = 0
  let personPending: { opening: string; done: Promise<boolean> } | null = null
  let quickCreates: QuickCreate[] = []

  function modal(): HTMLElement | null {
    const el = document.getElementById('work-modal')
    return el instanceof HTMLElement ? el : null
  }

  /** The current opening of the dialog ('' before the first). */
  function currentOpening(): string {
    return modal()?.dataset.prksOpenGeneration ?? ''
  }

  /** True while the dialog is shown for `opening`. */
  function isOpening(opening: string): boolean {
    const el = modal()
    return !!el && !el.classList.contains('hidden') && (el.dataset.prksOpenGeneration ?? '') === opening
  }

  function trackQuickCreate(task: Promise<boolean>): Promise<boolean> {
    const entry: QuickCreate = {
      opening: currentOpening(),
      done: task.then(
        (ok) => ok === true,
        () => false,
      ),
    }
    quickCreates.push(entry)
    void entry.done.then(() => {
      quickCreates = quickCreates.filter((item) => item !== entry)
    })
    return entry.done
  }

  function pendingQuickCreates(opening: string): Array<Promise<boolean>> {
    return quickCreates.filter((entry) => entry.opening === opening).map((entry) => entry.done)
  }

  function setPersonPending(opening: string, done: Promise<boolean>): void {
    const entry = { opening, done }
    personPending = entry
    const clear = () => {
      if (personPending === entry) personPending = null
    }
    void done.then(clear, clear)
  }

  function pendingPerson(opening: string): Promise<boolean> | null {
    return personPending && personPending.opening === opening ? personPending.done : null
  }

  function clearErrors(): void {
    ;(Object.keys(errors) as NewFileField[]).forEach((key) => {
      errors[key] = ''
    })
    status.value = ''
  }

  function clearFromPdf(): void {
    Object.assign(fromPdf, { title: false, year: false, people: false, doi: '', isbn: '', publisher: '' })
    pdfProblem.value = ''
  }

  /** A new opening: nothing from the last one survives. */
  function reset(): void {
    clearFromPdf()
    kind.value = null
    pdf.value = null
    roles.value = []
    tags.value = []
    clearErrors()
    peopleError.value = ''
    busy.value = false
    folderDefault.value = false
    playlistId.value = ''
    creditIdx.value = -1
    counts.biblio = 0
    counts.more = 0
    personLocked.value = false
    videoMeta.value = null
    archive.value = null
    library.value = null
    triesFilm.value = false
    lastPreviewUrl = ''
    // A quick-create still running for the previous form no longer concerns
    // this one: Create must not wait on it.
    personPending = null
    quickCreates = []
  }

  return {
    kind,
    folders,
    persons,
    pdf,
    pictures,
    roles,
    tags,
    errors,
    peopleError,
    status,
    busy,
    folderDefault,
    playlistId,
    videoMeta,
    archive,
    library,
    triesFilm,
    keep,
    archivePdf,
    recording,
    counts,
    creditIdx,
    personLocked,
    fromPdf,
    pdfProblem,
    clearFromPdf,
    currentOpening,
    isOpening,
    trackQuickCreate,
    pendingQuickCreates,
    setPersonPending,
    pendingPerson,
    clearErrors,
    reset,
    inFlight,
    getInFlight: () => inFlight.value,
    setInFlight: (opening: string | null) => {
      inFlight.value = opening
    },
    getLastPreviewUrl: () => lastPreviewUrl,
    setLastPreviewUrl: (url: string) => {
      lastPreviewUrl = url
    },
    nextPreviewSeq: () => ++previewSeq,
    isPreviewSeq: (seq: number) => seq === previewSeq,
  }
}

export type NewFileState = ReturnType<typeof createNewFileState>

export const NEW_FILE_STATE: InjectionKey<NewFileState> = Symbol('new-file-state')

export function useNewFileState(): NewFileState {
  const state = inject(NEW_FILE_STATE)
  if (!state) throw new Error('New File state is not provided')
  return state
}
