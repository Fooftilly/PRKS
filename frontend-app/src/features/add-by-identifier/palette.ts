import { LOOKUP_SERVICES, type LookupResult } from '../../api/metadata-lookup'
import { PrksApiError } from '../../api/http'
import type { AlikeWork } from '../../api/works-alike'
import { readIdentifier, type Identifier } from '../../domain/identifiers'
import { t, type LiveText } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { defaultFolderId } from '../create-forms/new-file/folder'
import { runtime } from '../create-forms/new-file/runtime'
import { createReference } from './add'
import { askFailure, askFor, filesWith, foundFacts, kindLabel } from './ask'
import { editOnOpen } from './edit-next'
import { startNewFileWith } from './start'

/** A row of Search or jump (`command-palette.js`). `open` rows are its own; it hands the others back to `run`. */
export interface IdentifierRow {
  id: string
  kind: 'open' | 'identifier'
  actionId?: Action
  hash?: string
  label: string
  subtitle: string
  note?: string
  action?: string
  actionAdds?: boolean
  icon: string
  section: 'identifier'
  heading: string
}
type Action = 'look-up' | 'wait' | 'add' | 'add-and-edit' | 'by-hand'

type Step =
  | { at: 'start' }
  | { at: 'asking' }
  | { at: 'known'; works: readonly AlikeWork[] }
  | { at: 'found'; result: LookupResult; folderId: string; folder: string; adding: boolean; failed: boolean }
  | { at: 'failed'; text: LiveText; final: boolean }

/** Somebody who types a number by hand passes several valid prefixes of a DOI. */
const PAUSE_MS = 300

export interface IdentifierRows {
  /** The text of the search field changed; '' when Search or jump closes. */
  setQuery: (text: string) => void
  rows: () => IdentifierRow[]
  /** What a screen reader hears when the rows change. */
  status: () => string
  /** `close` closes Search or jump. */
  run: (actionId: string, close: () => void) => Promise<void>
  subscribe: (changed: () => void) => void
}

export function createIdentifierRows(): IdentifierRows {
  let identifier: Identifier | null = null
  let step: Step = { at: 'start' }
  let request: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let changed = (): void => {}

  function go(next: Step): void {
    step = next
    changed()
  }

  function cancel(): void {
    clearTimeout(timer)
    request?.abort()
    request = null
  }

  /** A step that a later one can replace: its answer counts only while `current()`. */
  function begin(): { signal: AbortSignal; current: () => boolean } {
    cancel()
    const mine = new AbortController()
    request = mine
    return { signal: mine.signal, current: () => request === mine }
  }

  async function checkLibrary(asked: Identifier): Promise<void> {
    const { signal, current } = begin()
    try {
      const works = await filesWith(asked, signal)
      if (current() && works.length) go({ at: 'known', works })
    } catch {
      // Only a help: the look-up itself checks again and reports.
    }
  }

  function setQuery(text: string): void {
    const next = window.prksLibraryReadOnly?.() ? null : readIdentifier(text)
    if (next?.kind === identifier?.kind && next?.value === identifier?.value) return
    cancel()
    identifier = next
    step = { at: 'start' }
    if (next) timer = setTimeout(() => void checkLibrary(next), PAUSE_MS)
  }

  async function folderName(id: string): Promise<string> {
    if (!id) return ''
    const folders = await runtime().fetchFolders?.().catch(() => null)
    return String(folders?.find(folder => String(folder.id) === id)?.title || '')
  }

  async function lookUp(asked: Identifier): Promise<void> {
    const folderId = defaultFolderId(runtime(), window.location.hash)
    const { signal, current } = begin()
    go({ at: 'asking' })
    try {
      const answer = await askFor(asked, signal)
      if (!current()) return
      if ('known' in answer) return go({ at: 'known', works: answer.known })
      const folder = await folderName(folderId)
      if (current()) go({ at: 'found', result: answer.found, folderId, folder, adding: false, failed: false })
    } catch (error) {
      if (!current()) return
      go({ at: 'failed', text: askFailure(error, asked), final: error instanceof PrksApiError && error.code === 'LOOKUP_NOT_FOUND' })
    }
  }

  async function add(asked: Identifier, found: Extract<Step, { at: 'found' }>, edit: boolean, close: () => void): Promise<void> {
    if (found.adding) return
    const { current } = begin()
    go({ ...found, adding: true, failed: false })
    try {
      const workId = await createReference(asked, found.result, found.folderId)
      // Search or jump was closed or has another text: the file is saved, but nobody waits for its page.
      if (!current()) return
      close()
      if (edit) editOnOpen(workId)
      runtime().prksNavigate?.(`#/works/${encodeURIComponent(workId)}`)
    } catch {
      if (current()) go({ ...found, adding: false, failed: true })
    }
  }

  async function run(actionId: string, close: () => void): Promise<void> {
    const asked = identifier
    if (!asked) return
    if (actionId === 'look-up') return lookUp(asked)
    if (step.at === 'found' && (actionId === 'add' || actionId === 'add-and-edit')) {
      return add(asked, step, actionId === 'add-and-edit', close)
    }
    if (actionId === 'by-hand') {
      close()
      startNewFileWith(asked.value)
      window.openModal?.('work-modal')
    }
  }

  function rows(): IdentifierRow[] {
    if (!identifier) return []
    const kind = kindLabel(identifier)
    const heading = step.at === 'known' ? t('identifier.alreadyHere')
      : step.at === 'found' ? t('identifier.foundBy', { kind }) : t('identifier.addBy', { kind })
    const row = (actionId: Action, label: string, subtitle: string, icon: string, more: Partial<IdentifierRow> = {}): IdentifierRow =>
      ({ id: `identifier-${actionId}`, kind: 'identifier', actionId, label, subtitle, icon, section: 'identifier', heading, ...more })
    const again = (subtitle: string) => row('look-up', t('identifier.lookUp', { kind }), subtitle, 'search')

    if (step.at === 'start') return [again(joinFacts([identifier.value, t('identifier.asks', LOOKUP_SERVICES[identifier.kind])]))]
    if (step.at === 'asking') return [row('wait', t('identifier.looking', { kind }), identifier.value, 'search')]
    if (step.at === 'known') {
      return step.works.map(work => ({
        id: `identifier-open-${work.id}`, kind: 'open', hash: `#/works/${encodeURIComponent(work.id)}`, label: work.title || work.id,
        subtitle: joinFacts([work.author, work.year, work.folder?.title]), action: t('alike.open'), icon: 'file-text', section: 'identifier', heading,
      }))
    }
    if (step.at === 'failed') {
      const byHand = t('identifier.byHandNote', { kind })
      const why = step.text()
      return step.final
        ? [row('by-hand', t('identifier.byHand'), `${why} ${byHand}`, 'pencil')]
        : [row('look-up', t('identifier.again'), why, 'search'), row('by-hand', t('identifier.byHand'), byHand, 'pencil')]
    }
    const { result, folder, adding, failed } = step
    const from = t('identifier.from', { service: result.service.name })
    return [
      row(adding ? 'wait' : 'add', result.fields.title || identifier.value, foundFacts(result), 'file-text', {
        note: failed ? t('identifier.addingFailed') : [from, folder && t('identifier.goesTo', { folder })].filter(Boolean).join(' '),
        action: adding ? t('identifier.adding') : t('identifier.add'),
        actionAdds: !adding,
      }),
      row(adding ? 'wait' : 'add-and-edit', t('identifier.addAndEdit'), '', 'pencil', { id: 'identifier-add-and-edit' }),
    ]
  }

  function status(): string {
    if (!identifier) return ''
    const kind = kindLabel(identifier)
    if (step.at === 'asking') return t('identifier.looking', { kind })
    if (step.at === 'found') return step.failed ? t('identifier.addingFailed') : joinFacts([t('identifier.foundBy', { kind }), step.result.fields.title])
    if (step.at === 'known') return joinFacts([t('identifier.alreadyHere'), step.works[0].title])
    return step.at === 'failed' ? step.text() : ''
  }

  return { setQuery, rows, status, run, subscribe: (listener) => { changed = listener } }
}

export function registerIdentifierRows(target: Window): void {
  target.prksIdentifierRows = createIdentifierRows()
}
