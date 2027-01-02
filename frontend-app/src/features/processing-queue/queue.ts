/**
 * The Processing queue page's state (PostgreSQL Library, §11.5).
 *
 * The page reads the queue itself, one page at a time, and every change goes
 * through the queue's own routes: upload by picker or drop, draft edit at
 * the item's revision, import (one, or the selected items as a batch) and
 * remove. A refusal that carries the item as it now is replaces the painted
 * item, so a stale revision shows the current draft rather than a guess.
 * Nothing here is cached in the browser: the queue is online-only. Queue calls
 * bypass TanStack Query (no retries), so every catch reports a final transport
 * failure to PRKS reachability itself. A read waits for pending writes and
 * is taken again when a write overtakes it, so it never paints over a newer
 * answer (read-after-write).
 */
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { reactive, ref } from 'vue'
import { newRequestId } from '../../api/request-id'
import type { Look } from '../looks/looks'
import {
  uploadWasRefused,
  deleteProcessingItem,
  getProcessingItem,
  importProcessingItem,
  importProcessingItems,
  listProcessingItems,
  processingErrorMessage,
  processingRefusal,
  updateProcessingItem,
  uploadProcessingItem,
  type ProcessingDuplicates,
  type ProcessingImportResult,
  type ProcessingItem,
  type ProcessingItemEdit,
  type ProcessingItemImported,
  type ProcessingItemPage,
  type ProcessingItemUploaded,
} from '../../api/processing-items'
import { LARGE_FILE_BYTES } from '../../api/file-uploads'
import { isAbortError, noteFinalPrksTransportFailure } from '../../api/http'
import type { AlikeWork } from '../../api/works-alike'
import { asKnown, fileKind } from '../add-source/file-kind'
import { refusal as fileRefusal } from '../add-source/refusal'
import { rememberAlike } from '../alike/added'
import { showMessage } from '../undo/undo'

/** The client calls the queue makes; tests pass fakes. */
export interface ProcessingQueueApi {
  list(options: { cursor?: string | null }): Promise<ProcessingItemPage>
  item(id: string): Promise<ProcessingItem>
  upload(file: File, key: string, onProgress: (sent: number, total: number) => void, folderId?: string): Promise<ProcessingItemUploaded>
  update(id: string, revision: number, edit: ProcessingItemEdit): Promise<ProcessingItem>
  remove(id: string): Promise<ProcessingItem>
  importOne(id: string, choice?: { revision: number }): Promise<ProcessingItemImported>
  importMany(ids: readonly string[]): Promise<ProcessingImportResult[]>
}

export const browserProcessingQueueApi: ProcessingQueueApi = {
  list: (options) => listProcessingItems(options),
  item: (id) => getProcessingItem(id),
  upload: (file, key, onProgress, folderId) => uploadProcessingItem(file, key, { onProgress, folderId }),
  update: updateProcessingItem,
  remove: deleteProcessingItem,
  importOne: importProcessingItem,
  importMany: importProcessingItems,
}

/** A folder or document type a card picks from. */
export interface ProcessingQueueOption {
  value: string
  label: string
  path?: string
  look?: Look
}

/** One finished import, for the page to link to the Work. */
export interface ProcessingImported {
  itemId: string
  title: string
  workId: string
}

/** An import told in the queue at the place of its file, until {@link ProcessingQueue.forget}. */
export interface ProcessingDeparture {
  id: string
  /** The item it stands before; null at the end. */
  before: string | null
  /** 1 names the Work; more is a batch. */
  count: number
  title: string
  workId: string
}

/** One upload's outcome, in the order the files were given. */
export interface ProcessingUploadNote {
  batch: number
  /** The key that the file goes up under. */
  key: string
  filename: string
  /** 'sending' while the bytes go up; an item is shown only once it is 'done'. */
  state: 'sending' | 'done' | 'failed'
  /** Bytes sent so far, as a whole percentage. */
  percent: number
  /** Resolved when the row renders, so a fixed outcome follows the language. */
  message: LiveText
  /** The queue item the upload became, once the queue answered. */
  itemId: string | null
  alreadyQueued?: boolean
  duplicates: ProcessingDuplicates | null
}

export type QueueAction = 'save' | 'save-import' | 'import' | 'batch' | 'remove'

export interface ProcessingQueueState {
  items: ProcessingItem[]
  nextCursor: string | null
  loading: boolean
  loaded: boolean
  loadError: LiveText
  uploading: number
  uploadBatch: number
  uploads: ProcessingUploadNote[]
  selected: Set<string>
  busy: Map<string, QueueAction>
  /** Cards with unsaved edits; an import would use the saved draft and lose them. */
  dirty: Set<string>
  errors: Record<string, LiveText>
  imported: ProcessingImported[]
  departures: ProcessingDeparture[]
}

/** A server explanation shows as sent; a built-in fallback follows the language. */
function errorText(error: unknown, fallback: LiveText): LiveText {
  return () => processingErrorMessage(error, fallback())
}

const LOAD_FAILURE = (): string => t('processing.queue.loadFailed')
const UPLOAD_FAILURE = (): string => t('processing.queue.uploadFailed')
const SAVE_FAILURE = (): string => t('processing.queue.saveFailed')
const IMPORT_FAILURE = (): string => t('processing.queue.importFailed')
const REMOVE_FAILURE = (): string => t('processing.queue.deleteFailed')
/** The server's per-request import limit (`IMPORT_BATCH_MAX` in backend/api_contract/processing_items.py). */
export const PROCESSING_IMPORT_BATCH_LIMIT = 500
/** Reads a write overtook before the queue keeps its own painted state. */
const READ_ATTEMPTS = 3
/** Waits before asking again for what the server read in a new PDF. News starts them again. */
const FACT_DELAYS_MS = [700, 1000, 2000, 4000, 8000, 15000, 30000]
/** Items asked for at a time: the server reads one PDF after another. */
const FACT_BATCH = 6

/**
 * Tell the offline caches an import may have changed the Library (Folders,
 * People, Works browse, Recently added), as the classic Processing records
 * do. Called for every import that was sent, whatever the reply: a failed
 * reply cannot prove the server did not commit.
 */
function markImportSent(): void {
  ;(globalThis as { prksMarkProcessingImportChanged?: () => void }).prksMarkProcessingImportChanged?.()
}

/**
 * The draft a card shows once its item has a new revision. A field the user
 * changed after the draft they submitted was taken keeps that newer edit; any
 * other field takes the item's value. Without a submitted draft (a refusal or
 * another tab's change) every field takes the item's value.
 */
export function repaintDraft<T extends Record<string, string>>(shown: T, submitted: T | null, incoming: T): T {
  if (!submitted) return { ...incoming }
  const next = { ...incoming }
  for (const key of Object.keys(incoming) as (keyof T)[]) {
    if (shown[key] !== submitted[key]) next[key] = shown[key]
  }
  return next
}

/** The title an import gives a Work whose draft has none (`backend/domain/processing/imports.py`). */
export function titleFromFilename(filename: string): string {
  const dot = filename.lastIndexOf('.')
  const stem = /[^.]/.test(filename.slice(0, Math.max(dot, 0))) ? filename.slice(0, dot) : filename
  return stem.trim()
}

/** Counts the uploads that ended after their page was closed: a page that is open now reads the queue again. */
export const arrived = ref(0)

export class ProcessingQueue {
  readonly state: ProcessingQueueState
  /** Writes sent and not answered; a read waits for them. */
  private writes = 0
  /** Moves at every write's start and end; a read taken across a move is stale. */
  private epoch = 0
  private idle: (() => void)[] = []
  private factTimer: ReturnType<typeof setTimeout> | null = null
  private factWait = 0
  private readonly factAsks = new Map<string, number>()
  private closed = false
  /** Items that left the queue while this page is open. */
  private readonly gone = new Set<string>()
  /** Every item that a page of the queue listed. */
  private readonly listed = new Set<string>()
  private readonly alike = new Map<string, readonly AlikeWork[]>()

  constructor(
    private readonly api: ProcessingQueueApi = browserProcessingQueueApi,
    /** Called with the number of ready items painted after every change. */
    private readonly onCount: (count: number) => void = () => {},
    /** Called whenever a card's unsaved mark changes. */
    private readonly onDirty: () => void = () => {},
  ) {
    this.state = reactive<ProcessingQueueState>({
      items: [],
      nextCursor: null,
      loading: false,
      loaded: false,
      loadError: NO_TEXT,
      uploading: 0,
      uploadBatch: 0,
      uploads: [],
      selected: new Set(),
      busy: new Map(),
      dirty: new Set(),
      errors: {},
      imported: [],
      departures: [],
    }) as ProcessingQueueState
  }

  private count(): void {
    this.onCount(this.state.items.length)
  }

  /** The item after `id`: where a departure stands. */
  private after(id: string): string | null {
    const at = this.state.items.findIndex((one) => one.id === id)
    return (at < 0 ? undefined : this.state.items[at + 1]?.id) ?? null
  }

  private drop(id: string): void {
    this.gone.add(id)
    const next = this.after(id)
    for (const one of this.state.departures) if (one.before === id) one.before = next
    this.state.items = this.state.items.filter((one) => one.id !== id)
    this.state.selected.delete(id)
    if (this.state.dirty.delete(id)) this.onDirty()
    delete this.state.errors[id]
  }

  /** Paint `item` as it now is: a ready item replaces its row, a marker leaves the queue. */
  private place(item: ProcessingItem): void {
    if (item.status !== 'ready') {
      this.drop(item.id)
      return
    }
    const at = this.state.items.findIndex((one) => one.id === item.id)
    if (at === -1) this.state.items = [...this.state.items, item]
    else this.state.items.splice(at, 1, item)
  }

  /** An upload's answer. The queue can have shown, changed or imported its item before it came. */
  private async receive(item: ProcessingItem): Promise<void> {
    const shown = (id: string) => this.state.items.find((one) => one.id === id)
    let now = item
    // Listed once and not any more: another tab took it, or it stands on a later page.
    if (this.listed.has(item.id) && !this.gone.has(item.id) && !shown(item.id)) {
      try {
        now = await this.api.item(item.id)
      } catch (error) {
        noteFinalPrksTransportFailure(error)
        return
      }
    }
    const painted = shown(now.id)
    if (!this.gone.has(now.id) && !(painted && painted.revision >= now.revision)) this.place(now)
  }

  private depart(departure: ProcessingDeparture): void {
    this.state.departures = [...this.state.departures.filter((one) => one.id !== departure.id), departure]
  }

  /** The queue has shown the departure long enough. */
  forget(id: string): void {
    this.state.departures = this.state.departures.filter((one) => one.id !== id)
  }

  /** The page is gone: ask for nothing more. */
  close(): void {
    this.closed = true
    if (this.factTimer) clearTimeout(this.factTimer)
    this.factTimer = null
  }

  /**
   * Ask for what the server reads in each new PDF, with growing waits. A
   * server whose worker does not run answers nothing, so the page stops asking.
   */
  private watchFacts(): void {
    this.factWait = 0
    this.factAsks.clear()
    if (this.factTimer) clearTimeout(this.factTimer)
    this.scheduleFacts()
  }

  private scheduleFacts(): void {
    this.factTimer = null
    const open = this.openFacts()
    // Every row is asked once, also after the waits are used up.
    const delay = FACT_DELAYS_MS[this.factWait] ?? (open.some((id) => !this.factAsks.has(id)) ? FACT_DELAYS_MS.at(-1) : undefined)
    if (this.closed || delay === undefined || !open.length) return
    this.factWait += 1
    this.factTimer = setTimeout(() => void this.askFacts(), delay)
  }

  /** The rows whose PDF details are still to come, those asked least first. */
  private openFacts(): string[] {
    const times = (id: string) => this.factAsks.get(id) ?? 0
    return this.state.items.filter((one) => !one.pdf && (!one.media_format || one.media_format === 'epub') && times(one.id) < FACT_DELAYS_MS.length)
      .map((one) => one.id).sort((a, b) => times(a) - times(b))
  }

  private async askFacts(): Promise<void> {
    const wanted = this.openFacts().slice(0, FACT_BATCH)
    for (const id of wanted) this.factAsks.set(id, (this.factAsks.get(id) ?? 0) + 1)
    const answers = await Promise.allSettled(wanted.map((id) => this.api.item(id)))
    if (this.closed) return
    for (const answer of answers) {
      if (answer.status === 'rejected') {
        noteFinalPrksTransportFailure(answer.reason)
        continue
      }
      const read = answer.value
      const at = this.state.items.findIndex((one) => one.id === read.id)
      const shown = this.state.items[at]
      if (read.status !== 'ready') this.factAsks.set(read.id, FACT_DELAYS_MS.length)
      if (!shown || shown.pdf || !read.pdf) continue
      // The reader fills only a draft at the painted revision. A newer draft is another tab's.
      this.state.items.splice(at, 1, read.revision === shown.revision ? read : { ...shown, pdf: read.pdf })
      this.factWait = 0
    }
    this.scheduleFacts()
  }

  /** Run one write so that reads are fenced behind it. */
  private async write<T>(run: () => Promise<T>): Promise<T> {
    this.writes += 1
    this.epoch += 1
    try {
      return await run()
    } finally {
      this.writes -= 1
      this.epoch += 1
      if (!this.writes) for (const wake of this.idle.splice(0)) wake()
    }
  }

  private settled(): Promise<void> {
    return this.writes ? new Promise((resolve) => this.idle.push(resolve)) : Promise.resolve()
  }

  /**
   * A page read after every pending write has answered, and taken again when
   * a write starts or ends, or an upload of a closed page arrives, while it is in flight, so a read never paints over
   * a newer save, import, removal or upload. Null when writes kept overtaking
   * it: what is painted already holds the answers of this page's own writes.
   */
  private async freshPage(cursor: string | null): Promise<ProcessingItemPage | null> {
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
      await this.settled()
      const epoch = this.epoch + arrived.value
      const page = await this.api.list({ cursor })
      if (epoch === this.epoch + arrived.value) return page
    }
    return null
  }

  /** Read the first page again, or the next one with `more`. */
  async load(more = false): Promise<void> {
    if (this.state.loading) return
    if (more && !this.state.nextCursor) return
    this.state.loading = true
    const before = arrived.value
    let again = more
    let overtaken = false
    try {
      const page = await this.freshPage(more ? this.state.nextCursor : null)
      if (!page) {
        again = true
        overtaken = !this.state.loaded
        return
      }
      for (const one of page.items) this.listed.add(one.id)
      if (more) {
        const known = new Set(this.state.items.map((one) => one.id))
        this.state.items = [...this.state.items, ...page.items.filter((one) => !known.has(one.id))]
      } else {
        // A card with unsaved edits keeps the item it was painted from: it
        // stays shown when the first page no longer lists it (a later page, a
        // fresh upload), and a newer revision from elsewhere does not repaint
        // over the edits. Its Save goes at the painted revision, so a change
        // made elsewhere comes back as a refusal carrying the item as it now is.
        const painted = new Map(this.state.items.filter((one) => this.state.dirty.has(one.id)).map((one) => [one.id, one]))
        const fresh = new Set(page.items.map((one) => one.id))
        const kept = [...painted.values()].filter((one) => !fresh.has(one.id))
        this.state.items = [...page.items.map((one) => painted.get(one.id) ?? one), ...kept]
        const live = new Set(this.state.items.map((one) => one.id))
        for (const id of [...this.state.selected]) if (!live.has(id)) this.state.selected.delete(id)
      }
      this.state.nextCursor = page.nextCursor
      this.state.loadError = NO_TEXT
      this.state.loaded = true
      this.count()
      this.watchFacts()
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      this.state.loadError = errorText(error, LOAD_FAILURE)
    } finally {
      this.state.loading = false
      // A next page does not list what arrived, and nothing that is painted does when uploads kept overtaking the read.
      // Without a first read nobody sees what was in the queue before.
      if (!this.closed && (overtaken || (again && before !== arrived.value))) void this.load()
    }
  }

  /**
   * Upload PDFs one after another, each with its own note and progress.
   * An item appears only once the queue has answered with it, so a failed
   * upload never shows one. Anything but a PDF is refused here. A new item
   * starts with the Folder the files were given for.
   */
  async upload(files: readonly File[], folderId = ''): Promise<void> {
    // Keep overlapping progress and warnings. Only the newest drop contributes
    // normal receipts, even for files an earlier batch starts sending later.
    if (!files.length) return
    const batch = ++this.state.uploadBatch
    if (!this.state.uploading) this.state.uploads = []
    for (const file of files) {
      const key = newRequestId()
      this.state.uploads.push({ batch, key, filename: file.name, state: 'sending', percent: 0, message: NO_TEXT, itemId: null, duplicates: null })
      // The reactive proxy of this file's note, so progress repaints and stays on this row.
      const own = this.state.uploads[this.state.uploads.length - 1]
      const note = () => own
      this.state.uploading += 1
      try {
        const known = await fileKind(file)
        const refused = fileRefusal(known, file.name)
        if (refused) {
          Object.assign(note(), { state: 'failed', message: refused })
          continue
        }
        const send = () => this.api.upload(asKnown(file, known), key, (sent, total) => {
          note().percent = total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0
        }, folderId)
        // A large file takes long, and the queue can be read meanwhile.
        const uploaded = await (file.size > LARGE_FILE_BYTES ? send() : this.write(send))
        this.epoch += 1
        if (this.closed) arrived.value += 1
        await this.receive(uploaded.item)
        const filed = !uploaded.created || !folderId || uploaded.item.draft?.target_folder_id === folderId
        this.watchFacts()
        const dup = uploaded.duplicates
        const hasDup = dup.items.length > 0 || dup.works.length > 0
        Object.assign(note(), {
          state: 'done',
          percent: 100,
          message: !filed ? () => t('addSource.folderNotSet') : uploaded.created ? () => t('processing.queue.added') : () => t('processing.queue.alreadyQueued'),
          itemId: uploaded.item.id,
          alreadyQueued: !uploaded.created,
          duplicates: hasDup ? dup : null,
        })
      } catch (error) {
        if (isAbortError(error)) {
          this.state.uploads = this.state.uploads.filter((one) => one !== own)
          continue
        }
        noteFinalPrksTransportFailure(error)
        const reason = errorText(error, UPLOAD_FAILURE)
        Object.assign(note(), { state: 'failed', message: reason })
        // Nothing shows this row any more.
        if (this.closed) showMessage(uploadWasRefused(error) ? t('addSource.large.notAdded', { file: file.name, reason: reason() }) : t('addSource.large.unknown', { file: file.name }))
      } finally {
        this.state.uploading -= 1
      }
    }
    this.count()
  }

  private async act<T>(id: string, action: QueueAction, fallback: LiveText, run: () => Promise<T>): Promise<T | null> {
    if (this.state.busy.has(id)) return null
    this.state.busy.set(id, action)
    delete this.state.errors[id]
    try {
      return await this.write(run)
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      const refusal = processingRefusal(error)
      if (refusal?.item) this.place(refusal.item)
      if (this.state.items.some((one) => one.id === id)) this.state.errors[id] = errorText(error, fallback)
      this.count()
      return null
    } finally {
      this.state.busy.delete(id)
    }
  }

  /** Save the draft at the painted revision. Return the revision acknowledged by this write. */
  async save(id: string, edit: ProcessingItemEdit, thenImport = false): Promise<number | null> {
    const item = this.state.items.find((one) => one.id === id)
    if (!item) return null
    const updated = await this.act(id, thenImport ? 'save-import' : 'save', SAVE_FAILURE, () => this.api.update(id, item.revision, edit))
    if (!updated) return null
    this.place(updated)
    return updated.revision
  }

  async remove(id: string): Promise<void> {
    const marker = await this.act(id, 'remove', REMOVE_FAILURE, () => this.api.remove(id))
    if (!marker) return
    this.state.uploads = this.state.uploads.filter(note => note.itemId !== id)
    this.drop(id)
    this.count()
  }

  async importOne(id: string, revision?: number): Promise<void> {
    // The server imports the saved draft; never discard edits typed while saving.
    if (this.state.dirty.has(id)) return
    // The server imports the saved draft and the card leaves on success, so
    // the draft is locked from the moment the import is sent.
    const done = await this.act(id, 'import', IMPORT_FAILURE, () => {
      // Only Save and import is bound to a particular write across tabs.
      const request = revision === undefined ? this.api.importOne(id) : this.api.importOne(id, { revision })
      return request.finally(markImportSent)
    })
    if (!done) return
    this.depart({ id, before: this.after(id), count: 1, title: done.title, workId: done.workId })
    this.drop(id)
    this.state.imported = [...this.state.imported, this.importedAs(id, done.title, done.workId, this.state.imported)]
    this.count()
  }

  /** A card reports the files that look like its own. */
  setAlike(id: string, works: readonly AlikeWork[]): void {
    this.alike.set(id, works)
  }

  /** The files with the same bytes that waited beside this one and were imported before it. */
  private sameImported(itemId: string, imported: readonly ProcessingImported[]): AlikeWork[] {
    const same = new Set(this.state.uploads.flatMap(({ itemId: id, duplicates }) => {
      const others = duplicates?.items.map(item => item.id) ?? []
      if (id === itemId) return others
      return id && others.includes(itemId) ? [id] : []
    }))
    return imported.filter(done => same.has(done.itemId))
      .map((done): AlikeWork => ({ id: done.workId, title: done.title, author: '', year: '', folder: null, match: 'file' }))
  }

  private importedAs(itemId: string, title: string, workId: string, imported: readonly ProcessingImported[]): ProcessingImported {
    // A card that was never open has not looked, but its upload named the files with the same bytes.
    const same = this.state.uploads.filter(note => note.itemId === itemId).flatMap(note => note.duplicates?.works ?? [])
      .map(({ id, title }): AlikeWork => ({ id, title, author: '', year: '', folder: null, match: 'file' }))
    rememberAlike(workId, [...new Map([...same, ...this.sameImported(itemId, imported), ...this.alike.get(itemId) ?? []].map(work => [work.id, work])).values()])
    this.alike.delete(itemId)
    return { itemId, title, workId }
  }

  /** A card reports whether its draft has unsaved edits. */
  setDirty(id: string, on: boolean): void {
    if (on) this.state.dirty.add(id)
    else this.state.dirty.delete(id)
    this.onDirty()
  }

  get batchPending(): boolean {
    return Array.from(this.state.busy.values()).includes('batch')
  }

  toggle(id: string, on: boolean): void {
    if (this.batchPending || this.state.busy.has(id)) return
    if (on) this.state.selected.add(id)
    else this.state.selected.delete(id)
  }

  /**
   * Import the selected items, each on its own; a failed one stays with its
   * message. Requests go one after another, at most the server's batch limit each.
   */
  async importSelected(): Promise<void> {
    if (this.batchPending) return
    const ids = this.state.items.map((one) => one.id).filter((id) => this.state.selected.has(id))
    if (!ids.length || ids.some((id) => this.state.busy.has(id))) return
    // The server imports the saved draft: a card with unsaved edits would lose them
    // (the page disables the batch and says so; each such card shows its own notice).
    if (ids.some((id) => this.state.dirty.has(id))) return
    for (const id of ids) {
      this.state.busy.set(id, 'batch')
      delete this.state.errors[id]
    }
    const first = ids[0]!
    let before = this.after(first)
    while (before && ids.includes(before)) before = this.after(before)
    const imported: ProcessingImported[] = []
    let at = 0
    try {
      for (; at < ids.length; at += PROCESSING_IMPORT_BATCH_LIMIT) {
        const chunk = ids.slice(at, at + PROCESSING_IMPORT_BATCH_LIMIT)
        const results = await this.write(() => this.api.importMany(chunk).finally(markImportSent))
        imported.push(...this.applyImports(results))
      }
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      const message = errorText(error, IMPORT_FAILURE)
      // The failed request and every one not sent yet.
      for (const id of ids.slice(at)) if (this.state.items.some((one) => one.id === id)) this.state.errors[id] = message
    } finally {
      for (const id of ids) {
        this.state.busy.delete(id)
      }
      const last = imported.at(-1)
      if (last) this.depart({ id: first, before, count: imported.length, title: last.title, workId: last.workId })
      this.count()
    }
  }

  private applyImports(results: readonly ProcessingImportResult[]): ProcessingImported[] {
    const imported: ProcessingImported[] = []
    for (const result of results) {
      if (result.ok && result.work_id) {
        this.drop(result.item_id)
        imported.push(this.importedAs(result.item_id, result.title ?? '', result.work_id, [...this.state.imported, ...imported]))
        continue
      }
      if (result.item) this.place(result.item)
      if (this.state.items.some((one) => one.id === result.item_id)) {
        this.state.errors[result.item_id] = result.message ? () => String(result.message) : IMPORT_FAILURE
      }
    }
    this.state.imported = [...this.state.imported, ...imported]
    return imported
  }
}
