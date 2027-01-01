import { nextTick } from 'vue'
import { vi, afterEach, beforeAll, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import workNotesStateClassic from '../../../../frontend/js/work-notes-state.js?raw'
import syncDiagnosticsSource from '../../../../frontend/js/sync-diagnostics.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import easyMdeVendorSource from '../../../../frontend/vendor/easymde/easymde.min.js?raw'
import { presentWorkResearchNotes, readyWorkResearchNotes, registerWorkResearchNotesBridge, resetWorkResearchNotesForTests } from './research-note-session'
import type { NoteSave, noteSaveView } from '../../lifecycle/note-save'
import { codeMirrorOptions, type CodeMirrorOptions } from './test-support/codemirror-options'

// The notes state loads the shared ACK core as the page does, from its global.
const workNotesStateSource = syncReconcileSource + '\n' + workNotesStateClassic

const open = async (ctx: WorkCtx, text: string): Promise<boolean> =>
  presentWorkResearchNotes(ctx, { id: 'work-a' }) && readyWorkResearchNotes(ctx, text, () => {})

type NoteEntry = {
  workId: string
  ownerTabId: string
  text: string
  state: string
}

type WorkCtx = {
  tabId: string
  generation: number
  destroyed: boolean
  ui: { workResearchNoteSession: NoteEntry | null; researchNotesHints: unknown }
  root: HTMLElement
  domId: (name: string) => string
  setEntity: (type: string, value: { id: string; text_content?: string; private_notes?: string; research_note_revision?: number; private_note_revision?: number } | null) => void
  getEntity: (type: string) => { id: string } | null
  setResource: (name: string, value: unknown) => void
  getResource: (name: string) => unknown
  clearResource: (name: string) => void
  query: (selector: string) => Element | null
  beginRoute: (route: { name: string; params: { workId: string } }) => number
  resourceTicket: (generation?: number) => unknown
  registerResource: (
    ticket: unknown,
    registration: { kind: string; value: unknown; suspendable: boolean; dispose: () => void },
  ) => string
  suspend: (host: HTMLElement) => boolean
  resume: (host: HTMLElement) => boolean
  unmount: (reason?: string) => void
  timers: Map<string, unknown>
}

type NotesWindow = {
  eval: (code: string) => void
  prksNoteSave: { noteSaveView: typeof noteSaveView }
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => WorkCtx
  prksDestroyAllTabContexts: () => void
  prksWorkNotesMarkEdit: (notes: { editGeneration?: number; drafting?: boolean; workId?: string }, workId: string, text: string, ctx?: WorkCtx) => number
  prksResearchNotesTextForWork: (workId: string, serverText: string, ctx: WorkCtx, serverRevision?: number) => string
  prksResearchNotesAcknowledged: (op: { operation: string; entity_id: string; payload: { text: string } }, revision: number) => void
  prksResearchNotesMayPaint: (owner: WorkCtx, workId: string, generation?: number) => boolean
  prksDestroyWorkNotesEditor: (ctx: WorkCtx) => void
  prksResetResearchDraftsForTest: () => void
  prksEnqueueWorkResearchNotesSave: (ctx: WorkCtx, workId: string) => Promise<{ code: string }>
  initEasyMDE: (ctx: WorkCtx, work: { id: string }, ticket: unknown) => void
  EasyMDE?: new (options: { element: HTMLTextAreaElement }) => {
    codemirror: { getInputField: () => HTMLElement; on: (event: string, handler: () => void) => void }
    value: () => string
  }
  prksSaveWorkNoteDurably: (
    workId: string,
    kind: string,
    text: string,
    observed?: { value: string; revision: number } | null,
  ) => Promise<{ code: string }>
  prksEnsureWorkNotesBase?: (
    ctx: WorkCtx,
    work: { id?: string; text_content?: string; private_notes?: string } | null,
    options?: { publish?: boolean },
  ) => Promise<{ research?: { value: string; revision: number } } | null>
  prksSync?: unknown
  prksRememberWorkNotesCanonical?: (ctx: WorkCtx, work: { id?: string }) => unknown
  prksRefreshPendingWorkNotes?: () => Promise<unknown>
  prksWorkNoteOperations?: (rows: unknown, workId: string, kind: string) => unknown[]
  prksWorkNoteObserved?: (ctx: WorkCtx, kind: string) => { value: string; revision: number } | null
  prksPendingWorkNoteText?: (workId: string, kind: string, fallback: string) => string
  prksOfflineRuntimeState?: () => string
  prksBrowserScope?: unknown
}

const notesWindow = window as unknown as NotesWindow

function mount(tabId: string): WorkCtx {
  const host = document.createElement('div')
  document.body.appendChild(host)
  notesWindow.prksMountTabContext(tabId, host)
  return notesWindow.prksGetTabContext(tabId)
}

function holdResearchNotesSave(workId = 'work-a') {
  const ctx = mount('main')
  ctx.setEntity('work', { id: workId })
  ctx.root.innerHTML = '<div data-prks-role="editor-status"></div>'
  const status = ctx.root.querySelector('[data-prks-role="editor-status"]') as HTMLElement
  const releases: Array<(value: { code: string }) => void> = []
  const rejects: Array<(reason?: unknown) => void> = []
  notesWindow.prksSaveWorkNoteDurably = async () => new Promise((resolve, reject) => {
    releases.push(resolve)
    rejects.push(reject)
  })
  const pending = notesWindow.prksEnqueueWorkResearchNotesSave(ctx, workId)
  return {
    ctx,
    status,
    pending,
    releases,
    rejects,
    refresh(nextId = workId) {
      const started = ctx.generation
      ctx.beginRoute({ name: 'work', params: { workId: nextId } })
      ctx.setEntity('work', { id: nextId })
      return started
    },
  }
}

/* A refreshed editor reads its state from the session, as initEasyMDE's resource does. */
function sessionNotes(ctx: { ui: { workResearchNoteSession: unknown } }, extra: object = {}) {
  const session = () => ctx.ui.workResearchNoteSession as NoteSave
  const view = () => notesWindow.prksNoteSave.noteSaveView(session())
  return Object.assign({
    saveView: view,
    get pendingSave() { return view().saving },
    get drafting() { return view().drafting },
    get saveError() { return view().error },
    get latestSaveToken() { return session().latestSaveToken },
    get settledSaveToken() { return session().settledSaveToken },
  }, extra)
}

function installRefreshedNotes(held: ReturnType<typeof holdResearchNotesSave>) {
  const started = held.refresh()
  const notes = sessionNotes(held.ctx)
  held.ctx.registerResource(held.ctx.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} })
  held.status.innerText = 'Saving...'
  return { started, notes }
}

beforeAll(() => {
  notesWindow.eval(ownerResourceSource)
  notesWindow.eval(tabContextSource)
  notesWindow.eval(noteSaveSource)
  notesWindow.eval(syncDiagnosticsSource)
  // A page without the durable queue, except for what every pane asks.
  notesWindow.eval("window.prksNoteOwner = (ctx) => ctx && ctx.getEntity ? ctx.getEntity('work') : null; window.prksIsNoteId = () => false")
  notesWindow.eval(syncReconcileSource)
  notesWindow.eval(worksSource)
  registerWorkResearchNotesBridge(window)
})

afterEach(() => {
  notesWindow.prksResetResearchDraftsForTest()
  resetWorkResearchNotesForTests()
  notesWindow.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('work research notes session', () => {
  it('gives a saved text up only for a note of a later revision', async () => {
    const page = window as unknown as Record<string, unknown>
    const before = [page.prksIsNoteBodyOperation, page.prksNoteBodyOf]
    page.prksIsNoteBodyOperation = () => true
    page.prksNoteBodyOf = (op: { payload: { text: string } }) => op.payload.text
    try {
      const held = holdResearchNotesSave()
      const shown = (text: string, revision?: number) => notesWindow.prksResearchNotesTextForWork('work-a', text, held.ctx, revision)
      const answer = (text: string, revision: number) => notesWindow.prksResearchNotesAcknowledged(
        { operation: 'SET_WORK_RESEARCH_NOTE', entity_id: 'work-a', payload: { text } }, revision)
      held.releases[0]({ code: 'saved' })
      await held.pending
      const notes = sessionNotes(held.ctx, { workId: 'work-a', editor: { value: () => 'Mine' } })
      held.ctx.registerResource(held.ctx.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} })
      const saved = notesWindow.prksEnqueueWorkResearchNotesSave(held.ctx, 'work-a')
      await vi.waitFor(() => { expect(held.releases).toHaveLength(2) })
      held.releases[1]({ code: 'saved' })
      await saved
      await vi.waitFor(() => { expect(held.ctx.ui.workResearchNoteSession?.state).toBe('committed') })

      expect(shown('Read before the save', 1)).toBe('Mine')
      answer('Another text', 2)
      expect(shown('Newer', 3)).toBe('Mine')
      answer('Mine', 2)
      expect(shown('Read before the save', 1)).toBe('Mine')
      answer('Mine', 4)
      answer('Mine', 2)
      expect(shown('Read before the second save', 3)).toBe('Mine')
      expect(shown('Newer', 5)).toBe('Newer')

      notesWindow.prksWorkNotesMarkEdit({ workId: 'work-a' }, 'work-a', 'Typed again', held.ctx)
      answer('Typed again', 6)
      expect(shown('Newest', 7)).toBe('Typed again')
    } finally {
      [page.prksIsNoteBodyOperation, page.prksNoteBodyOf] = before
    }
  })

  it('keeps each owner draft when two panes show the same Work', () => {
    const main = mount('main')
    const side = mount('side')
    main.setEntity('work', { id: 'work-a' })
    side.setEntity('work', { id: 'work-a' })
    notesWindow.prksWorkNotesMarkEdit({ workId: 'work-a' }, 'work-a', 'Main draft', main)
    notesWindow.prksWorkNotesMarkEdit({ workId: 'work-a' }, 'work-a', 'Side draft', side)
    expect(notesWindow.prksResearchNotesTextForWork('work-a', 'server', main)).toBe('Main draft')
    expect(notesWindow.prksResearchNotesTextForWork('work-a', 'server', side)).toBe('Side draft')
    expect(main.ui.workResearchNoteSession?.text).toBe('Main draft')
    expect(side.ui.workResearchNoteSession?.text).toBe('Side draft')
  })

  it('does not paint a Work A save onto the pane that now shows Work B', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    ctx.root.innerHTML = '<div data-prks-role="editor-status"></div>'
    const status = ctx.root.querySelector('[data-prks-role="editor-status"]') as HTMLElement
    let release: (value: { code: string }) => void = () => {}
    const saved: Array<{ workId: string; text: string }> = []
    notesWindow.prksSaveWorkNoteDurably = async (workId: string, kind: string, text: string) => {
      expect(kind).toBe('work-research-note')
      saved.push({ workId, text })
      return new Promise((resolve) => {
        release = resolve
      })
    }
    const pending = notesWindow.prksEnqueueWorkResearchNotesSave(ctx, 'work-a')
    expect(saved).toEqual([{ workId: 'work-a', text: '' }])
    expect(status.innerText).toBe('Saving...')
    ctx.setEntity('work', { id: 'work-b' })
    release({ code: 'saved' })
    await pending
    await nextTick()
    expect(saved).toEqual([{ workId: 'work-a', text: '' }])
    expect(status.innerText).toBe('Saving...')
    expect(notesWindow.prksResearchNotesMayPaint(ctx, 'work-a')).toBe(false)
    expect(notesWindow.prksResearchNotesMayPaint(ctx, 'work-b')).toBe(true)
  })

  it('records a three-argument mark-edit on the TabContext that holds the editor', () => {
    const main = mount('main')
    const side = mount('side')
    main.setEntity('work', { id: 'work-a' })
    side.setEntity('work', { id: 'work-a' })
    const notes = { workId: 'work-a', editGeneration: 0, drafting: false }
    main.registerResource(main.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} })
    notesWindow.prksWorkNotesMarkEdit(notes, 'work-a', 'Unscoped edit')
    expect(main.ui.workResearchNoteSession?.text).toBe('Unscoped edit')
    expect(main.ui.workResearchNoteSession?.ownerTabId).toBe(main.tabId)
    expect(side.ui.workResearchNoteSession).toBeNull()
  })

  it('does not paint a stale save onto a newer generation of the same Work', async () => {
    const held = holdResearchNotesSave()
    expect(held.status.innerText).toBe('Saving...')
    const started = held.refresh()
    expect(held.ctx.generation).not.toBe(started)
    held.status.innerText = 'Fresh editor'
    held.releases[0]({ code: 'saved' })
    await held.pending
    await nextTick()
    expect(held.status.innerText).toBe('Fresh editor')
    expect(notesWindow.prksResearchNotesMayPaint(held.ctx, 'work-a', started)).toBe(false)
  })

  it('settles save 1 onto a same-Work refresh that has no newer edit', async () => {
    const prior = {
      refresh: notesWindow.prksRefreshPendingWorkNotes,
      ops: notesWindow.prksWorkNoteOperations,
      offline: notesWindow.prksOfflineRuntimeState,
      scope: notesWindow.prksBrowserScope,
    }
    const cases = [
      { queued: false, offline: false, signedOut: false, status: 'All changes saved' },
      { queued: true, offline: false, signedOut: false, status: 'Waiting to sync' },
      { queued: true, offline: true, signedOut: false, status: 'Offline · saved locally' },
      { queued: true, offline: false, signedOut: true, status: 'Signed out · saved locally' },
      { queued: true, offline: true, signedOut: true, status: 'Offline · saved locally' },
    ]
    try {
      for (const item of cases) {
        notesWindow.prksResetResearchDraftsForTest()
        notesWindow.prksDestroyAllTabContexts()
        document.body.innerHTML = ''
        notesWindow.prksRefreshPendingWorkNotes = async () => (item.queued ? [{}] : [])
        notesWindow.prksWorkNoteOperations = () => (item.queued ? [{}] : [])
        notesWindow.prksOfflineRuntimeState = () => (item.offline ? 'offline' : 'online')
        notesWindow.prksBrowserScope = { signedOut: () => item.signedOut }
        const held = holdResearchNotesSave()
        expect(held.status.innerText).toBe('Saving...')
        const { started, notes } = installRefreshedNotes(held)
        held.releases[0]({ code: 'saved' })
        await held.pending
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(held.ctx.generation).not.toBe(started)
        expect(notes.pendingSave).toBe(false)
        expect(notes.drafting).toBe(false)
        expect(notes.saveError).toBe(false)
        expect(notes.settledSaveToken).toBe(notes.latestSaveToken)
        expect(held.status.innerText).toBe(item.status)
        expect(notesWindow.prksResearchNotesMayPaint(held.ctx, 'work-a', started)).toBe(false)
      }
    } finally {
      notesWindow.prksRefreshPendingWorkNotes = prior.refresh
      notesWindow.prksWorkNoteOperations = prior.ops
      notesWindow.prksOfflineRuntimeState = prior.offline
      notesWindow.prksBrowserScope = prior.scope
    }
  })

  it('keeps a domain save result on a same-Work refresh', async () => {
    const cases = [
      /* scope_busy is not an error: the body stays an unsaved draft and is
       * retried once the earlier save settles (#465). */
      {
        code: 'scope_busy',
        status: 'Still syncing — wait or resolve the conflict in Diagnostics',
        error: false,
      },
      {
        code: 'unknown_base',
        status: 'Notes cannot be saved yet — open this file while connected once',
        error: true,
      },
      { code: 'too-long', status: 'This note is too large to save', error: true },
      { code: 'unavailable', status: 'Local changes could not be read from browser storage', error: true },
    ]
    for (const item of cases) {
      notesWindow.prksResetResearchDraftsForTest()
      notesWindow.prksDestroyAllTabContexts()
      document.body.innerHTML = ''
      const held = holdResearchNotesSave()
      const { started, notes } = installRefreshedNotes(held)
      held.releases[0]({ code: item.code })
      await held.pending
      expect(held.ctx.generation).not.toBe(started)
      expect(notes.saveError).toBe(item.error)
      expect(notes.drafting).toBe(!item.error)
      expect(held.status.innerText).toBe(item.status)
      expect(notesWindow.prksResearchNotesMayPaint(held.ctx, 'work-a', started)).toBe(false)
    }
  })

  it('keeps a rejected save on the generic error after a same-Work refresh', async () => {
    const held = holdResearchNotesSave()
    const { started, notes } = installRefreshedNotes(held)
    held.rejects[0](new Error('storage failed'))
    await held.pending.catch(() => undefined)
    expect(held.ctx.generation).not.toBe(started)
    expect(notes.saveError).toBe(true)
    expect(held.status.innerText).toBe('Error saving changes')
    expect(notesWindow.prksResearchNotesMayPaint(held.ctx, 'work-a', started)).toBe(false)
  })

  it('does not let save 1 settle a newer same-Work save', async () => {
    const held = holdResearchNotesSave()
    expect(held.releases).toHaveLength(1)
    held.refresh()
    const notes = sessionNotes(held.ctx, { editor: { value: () => 'second draft' } })
    held.ctx.registerResource(held.ctx.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} })
    notesWindow.prksWorkNotesMarkEdit(notes, 'work-a', 'second draft', held.ctx)
    const second = notesWindow.prksEnqueueWorkResearchNotesSave(held.ctx, 'work-a')
    expect(held.releases).toHaveLength(2)
    expect(held.status.innerText).toBe('Saving...')
    expect(notes.pendingSave).toBe(true)
    const save2Token = notes.latestSaveToken
    const save2Settled = notes.settledSaveToken
    held.releases[0]({ code: 'saved' })
    await held.pending
    expect(notes.pendingSave).toBe(true)
    expect(notes.latestSaveToken).toBe(save2Token)
    expect(notes.settledSaveToken).toBe(save2Settled)
    expect(held.status.innerText).toBe('Saving...')
    expect(notesWindow.prksResearchNotesTextForWork('work-a', 'server', held.ctx)).toBe('second draft')
    held.releases[1]({ code: 'saved' })
    await second
  })

  it('names the interactive CodeMirror input File notes', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    ctx.root.innerHTML = `
      <div class="work-notes-editor-wrap">
        <textarea data-prks-role="research-notes-editor"></textarea>
      </div>`
    const input = document.createElement('textarea')
    const options = codeMirrorOptions()
    const previous = notesWindow.EasyMDE
    notesWindow.EasyMDE = class {
      codemirror: { getInputField: () => HTMLElement; on: (event: string, handler: () => void) => void } & CodeMirrorOptions
      constructor() {
        this.codemirror = {
          ...options,
          getInputField: () => input,
          on: () => {},
        }
      }
      value() { return '' }
    }
    try {
      notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ctx.resourceTicket())
      expect(input.getAttribute('aria-label')).toBe('File notes')
      expect(options.getOption('extraKeys')).toMatchObject({ 'Ctrl-B': 'bold', Tab: false, 'Shift-Tab': false })
    } finally {
      notesWindow.EasyMDE = previous
    }
  })

  it('keeps Work B base when a deferred Work A queue read completes', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', {
      id: 'work-a', text_content: 'A body', private_notes: 'A private', research_note_revision: 4, private_note_revision: 1,
    })
    ctx.setResource('workNotesCanonical', {
      id: 'work-a',
      text_content: 'A body',
      private_notes: 'A private',
      research_note_revision: 4,
      private_note_revision: 1,
    })
    ctx.root.innerHTML = '<div data-prks-role="editor-status">Ready</div>'
    const status = ctx.root.querySelector('[data-prks-role="editor-status"]') as HTMLElement
    const prior = {
      ensure: notesWindow.prksEnsureWorkNotesBase,
      sync: notesWindow.prksSync,
      save: notesWindow.prksSaveWorkNoteDurably,
      refresh: notesWindow.prksRefreshPendingWorkNotes,
      ops: notesWindow.prksWorkNoteOperations,
      observed: notesWindow.prksWorkNoteObserved,
      remember: notesWindow.prksRememberWorkNotesCanonical,
      pendingText: notesWindow.prksPendingWorkNoteText,
    }
    const saved: Array<{ workId: string; observed: { value: string; revision: number } | null | undefined }> = []
    let releaseRead: (rows: unknown[]) => void = () => {}
    try {
      notesWindow.eval(workNotesStateSource)
      notesWindow.prksSync = { store: { listOperations: () => new Promise((resolve) => {
        releaseRead = resolve
      }) } }
      notesWindow.prksSaveWorkNoteDurably = async (workId, _kind, _text, observed) => {
        saved.push({ workId, observed })
        return { code: 'saved' }
      }
      const pending = notesWindow.prksEnqueueWorkResearchNotesSave(ctx, 'work-a')
      expect(status.innerText).toBe('Saving...')
      ctx.beginRoute({ name: 'work', params: { workId: 'work-b' } })
      ctx.setEntity('work', { id: 'work-b', text_content: 'B body', private_notes: 'B private' })
      const baseB = {
        research: { value: 'B body', revision: 8 },
        private: { value: 'B private', revision: 2 },
      }
      ctx.setResource('workNotesCanonical', {
        id: 'work-b',
        text_content: 'B body',
        private_notes: 'B private',
      })
      ctx.setResource('workNotesObserved', baseB)
      status.innerText = 'B ready'
      releaseRead([])
      await pending
      expect(saved).toEqual([{
        workId: 'work-a',
        // The canonical note names no server read, so the base is not verified.
        observed: { value: 'A body', revision: 4, source: 'cache' },
      }])
      expect(ctx.getResource('workNotesObserved')).toEqual(baseB)
      expect(ctx.getResource('workNotesCanonical')).toEqual({
        id: 'work-b',
        text_content: 'B body',
        private_notes: 'B private',
      })
      expect(status.innerText).toBe('B ready')
      expect(notesWindow.prksResearchNotesMayPaint(ctx, 'work-a')).toBe(false)
    } finally {
      notesWindow.prksEnsureWorkNotesBase = prior.ensure
      notesWindow.prksSync = prior.sync
      notesWindow.prksSaveWorkNoteDurably = prior.save
      notesWindow.prksRefreshPendingWorkNotes = prior.refresh
      notesWindow.prksWorkNoteOperations = prior.ops
      notesWindow.prksWorkNoteObserved = prior.observed
      notesWindow.prksRememberWorkNotesCanonical = prior.remember
      notesWindow.prksPendingWorkNoteText = prior.pendingText
    }
  })

  it('keeps an unsaved buffer across a same-Work refresh', () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    notesWindow.prksWorkNotesMarkEdit({ workId: 'work-a' }, 'work-a', 'Still typing', ctx)
    ctx.beginRoute({ name: 'work', params: { workId: 'work-a' } })
    ctx.setEntity('work', { id: 'work-a' })
    expect(notesWindow.prksResearchNotesTextForWork('work-a', 'server', ctx)).toBe('Still typing')
    expect(ctx.ui.workResearchNoteSession?.text).toBe('Still typing')
  })

  it('drops hint resources when the editor is destroyed', () => {
    const ctx = mount('main')
    ctx.registerResource(ctx.resourceTicket(), { kind: 'workNotes', value: { editor: {} }, suspendable: true, dispose: function () {} })
    ctx.setResource('wikiWorkMap', { names: new Map() })
    ctx.setResource('wikiWorkList', [{ id: 'work-a' }])
    ctx.setResource('conceptHintList', [{ id: 'c1' }])
    ctx.setResource('argumentHintList', [{ id: 'a1' }])
    ctx.ui.researchNotesHints = { wiki: true }
    notesWindow.prksDestroyWorkNotesEditor(ctx)
    expect(ctx.getResource('workNotes')).toBeUndefined()
    expect(ctx.getResource('wikiWorkMap')).toBeUndefined()
    expect(ctx.getResource('wikiWorkList')).toBeUndefined()
    expect(ctx.getResource('conceptHintList')).toBeUndefined()
    expect(ctx.getResource('argumentHintList')).toBeUndefined()
    expect(ctx.ui.researchNotesHints).toBeNull()
  })

  it('dismisses this TabContext Research Notes mount when the editor is destroyed', async () => {
    const main = mount('main')
    const side = mount('side')
    main.setEntity('work', { id: 'work-a' })
    side.setEntity('work', { id: 'work-a' })
    for (const ctx of [main, side]) {
      ctx.root.innerHTML = `
        <div data-prks-role="work-research-notes-anchor"></div>`
    }
    expect(await open(main, 'Main note')).toBe(true)
    expect(await open(side, 'Side note')).toBe(true)
    await nextTick()
    notesWindow.prksDestroyWorkNotesEditor(main)
    await nextTick()
    expect(main.root.querySelector('[data-prks-role="research-notes-editor"]')).toBeNull()
    expect((side.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement).value).toBe('Side note')
    expect(await open(main, 'Again')).toBe(true)
    await nextTick()
    expect((main.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement).value).toBe('Again')
  })

  it('switches between writing and split view without replacing the draft', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    ctx.root.innerHTML = `
      <div class="work-workspace" data-work-id="work-a">
        <div data-prks-role="pdf-viewer"></div>
        <div data-prks-role="work-research-notes-anchor"></div>
      </div>`
    expect(await open(ctx, 'Draft')).toBe(true)
    await nextTick()
    const editor = ctx.root.querySelector<HTMLTextAreaElement>('[data-prks-role="research-notes-editor"]')!
    const focus = ctx.root.querySelector<HTMLButtonElement>('[data-prks-role="work-notes-focus"]')!
    const refresh = vi.fn()
    const scrollTo = vi.fn()
    const lines = { getScrollInfo: () => ({ top: 25, clientHeight: 100 }), cursorCoords: () => ({ top: 30, bottom: 50 }), scrollIntoView: vi.fn(), lineAtHeight: () => 1, heightAtLine: (line: number) => line * 20, scrollTo, changeGeneration: () => 1, getCursor: () => ({ line: 0, ch: 0 }) }
    const cm = Object.assign(document.createElement('div'), { className: 'CodeMirror', CodeMirror: { refresh, ...lines } })
    editor.after(cm)
    editor.value = 'Updated draft'
    focus.click()
    await nextTick()
    expect(focus.dataset.writing).toBe('true')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenLastCalledWith(null, 25)
    ctx.root.querySelector<HTMLButtonElement>('[data-prks-role="work-notes-collapse-btn"]')!.click()
    await nextTick()
    expect(focus.dataset.writing).toBe('false')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(ctx.root.querySelector('[data-prks-role="research-notes-editor"]')).toBe(editor)
    expect(editor.value).toBe('Updated draft')
  })

  it('mounts one Research Notes pane and keeps the unsaved text', async () => {
    const ctx = mount('main')
    ctx.setEntity('work', { id: 'work-a' })
    ctx.root.innerHTML = `
      <div class="work-workspace" data-work-id="work-a">
        <div data-prks-role="work-research-notes-anchor"></div>
      </div>`
    notesWindow.prksWorkNotesMarkEdit({ workId: 'work-a' }, 'work-a', 'Kept buffer', ctx)
    const text = notesWindow.prksResearchNotesTextForWork('work-a', 'server', ctx)
    expect(text).toBe('Kept buffer')
    expect(await open(ctx, text)).toBe(true)
    await nextTick()
    const fields = ctx.root.querySelectorAll('[data-prks-role="research-notes-editor"]')
    expect(fields).toHaveLength(1)
    const field = fields[0] as HTMLTextAreaElement
    const notesEditorId = `${ctx.domId('work-notes-editor-region')}-field`
    expect(field.value).toBe('Kept buffer')
    expect(field.id).toBe(notesEditorId)
    expect(ctx.root.querySelector(`label[for="${notesEditorId}"]`)?.textContent).toBe('File notes')
    expect(ctx.root.querySelector('.work-notes-title')?.textContent).toBe('File notes')
    expect(ctx.root.querySelector('[data-prks-role="work-notes-collapse-btn"]')).toBeInstanceOf(HTMLButtonElement)
    expect(ctx.root.querySelector('[data-prks-role="editor-status"]')).toBeInstanceOf(HTMLElement)
    expect(ctx.root.querySelector('.work-workspace')?.classList.contains('work-workspace--notes-collapsed')).toBe(false)
  })

  it('keeps Main and Secondary panes mounted at the same time', async () => {
    function shell(ctx: WorkCtx) {
      ctx.setEntity('work', { id: 'work-a' })
      ctx.root.innerHTML = `
        <div class="work-workspace" data-work-id="work-a">
          <div data-prks-role="work-research-notes-anchor"></div>
        </div>`
    }
    const main = mount('main')
    const side = mount('side')
    shell(main)
    shell(side)
    expect(await open(main, 'Main pane')).toBe(true)
    expect(await open(side, 'Side pane')).toBe(true)
    expect(await open(main, 'Main pane')).toBe(true)
    await nextTick()
    const mainField = main.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement
    const sideField = side.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement
    expect(mainField.value).toBe('Main pane')
    expect(sideField.value).toBe('Side pane')
    const mainEditorId = `${main.domId('work-notes-editor-region')}-field`
    const sideEditorId = `${side.domId('work-notes-editor-region')}-field`
    expect(mainField.id).toBe(mainEditorId)
    expect(sideField.id).toBe(sideEditorId)
    expect(mainEditorId).not.toBe(sideEditorId)
    expect(main.root.querySelector(`label[for="${mainEditorId}"]`)?.textContent).toBe('File notes')
    expect(side.root.querySelector(`label[for="${sideEditorId}"]`)?.textContent).toBe('File notes')
    expect(main.root.querySelectorAll('.work-notes-pane')).toHaveLength(1)
    expect(side.root.querySelectorAll('.work-notes-pane')).toHaveLength(1)
  })
})

type FakeEasyMDE = {
  element: HTMLTextAreaElement
  handlers: Map<string, () => void>
  destroyed: number
  text: string
  documentKeydowns: number
}

type LiveNotes = { workId: string; editor: { value: () => string } }

describe('Research Notes owner lifetime', () => {
  const built: FakeEasyMDE[] = []
  let subscribed = 0
  let stopped = 0
  let previousEasyMDE: NotesWindow['EasyMDE']
  let previousSync: unknown

  function installFakes() {
    built.length = 0
    subscribed = 0
    stopped = 0
    previousEasyMDE = notesWindow.EasyMDE
    previousSync = (window as unknown as { prksSync?: unknown }).prksSync
    const input = document.createElement('textarea')
    ;(notesWindow as unknown as { EasyMDE: unknown }).EasyMDE = class {
      record: FakeEasyMDE
      codemirror: {
        getInputField: () => HTMLElement
        on: (event: string, handler: () => void) => void
        off: (event: string, handler: () => void) => void
      } & CodeMirrorOptions
      constructor(options: { element: HTMLTextAreaElement }) {
        const record: FakeEasyMDE = { element: options.element, handlers: new Map(), destroyed: 0, text: '', documentKeydowns: 0 }
        this.record = record
        built.push(record)
        // Like vendored EasyMDE 2.21: render() binds a document keydown that
        // toTextArea() leaves in place and only cleanup() removes.
        this.documentOnKeyDown = () => { record.documentKeydowns += 1 }
        document.addEventListener('keydown', this.documentOnKeyDown, false)
        this.codemirror = {
          ...codeMirrorOptions(),
          getInputField: () => input,
          on: (event, handler) => { record.handlers.set(event, handler) },
          off: (event, handler) => {
            if (record.handlers.get(event) === handler) record.handlers.delete(event)
          },
        }
      }
      documentOnKeyDown: () => void
      value() { return this.record.text }
      toTextArea() { this.record.destroyed += 1 }
      cleanup() { document.removeEventListener('keydown', this.documentOnKeyDown) }
    }
    ;(window as unknown as { prksSync: unknown }).prksSync = {
      subscribe: () => {
        subscribed += 1
        return () => { stopped += 1 }
      },
    }
  }

  function restoreFakes() {
    ;(notesWindow as unknown as { EasyMDE: unknown }).EasyMDE = previousEasyMDE
    ;(window as unknown as { prksSync: unknown }).prksSync = previousSync
  }

  function paneOwner(tabId: string, workId = 'work-a'): WorkCtx {
    const ctx = mount(tabId)
    ctx.setEntity('work', { id: workId })
    ctx.root.innerHTML = `
      <div class="work-workspace" data-work-id="${workId}">
        <div data-prks-role="editor-status"></div>
        <div class="work-notes-editor-wrap">
          <textarea data-prks-role="research-notes-editor"></textarea>
        </div>
      </div>`
    return ctx
  }

  function live(ctx: WorkCtx): LiveNotes | undefined {
    return ctx.getResource('workNotes') as LiveNotes | undefined
  }

  function parking(): HTMLElement {
    const host = document.createElement('div')
    document.body.appendChild(host)
    return host
  }

  afterEach(() => {
    restoreFakes()
  })

  it('builds nothing from a ticket captured before the route moved on', () => {
    installFakes()
    const ctx = paneOwner('main')
    const ticket = ctx.resourceTicket()
    ctx.beginRoute({ name: 'work', params: { workId: 'work-a' } })
    ctx.setEntity('work', { id: 'work-a' })
    notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ticket)
    expect(built).toHaveLength(0)
    expect(live(ctx)).toBeUndefined()
    expect(subscribed).toBe(0)
  })

  it('builds nothing after a cold park, including once the owner remounts', () => {
    installFakes()
    const ctx = paneOwner('main')
    const ticket = ctx.resourceTicket()
    ctx.unmount('park')
    const host = document.createElement('div')
    document.body.appendChild(host)
    notesWindow.prksMountTabContext('main', host)
    const again = notesWindow.prksGetTabContext('main')
    again.setEntity('work', { id: 'work-a' })
    again.root.innerHTML = '<textarea data-prks-role="research-notes-editor"></textarea>'
    notesWindow.initEasyMDE(again, { id: 'work-a' }, ticket)
    expect(built).toHaveLength(0)
    expect(live(again)).toBeUndefined()
  })

  it('keeps the same editor and debounce across warm park and destroys it once on cold release', () => {
    installFakes()
    const ctx = paneOwner('main')
    notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ctx.resourceTicket())
    const notes = live(ctx)
    expect(notes?.workId).toBe('work-a')
    expect(built).toHaveLength(1)
    expect(subscribed).toBe(1)
    built[0].text = 'typed'
    built[0].handlers.get('change')?.()
    expect(ctx.timers.has('saveNotesTimeout')).toBe(true)

    expect(ctx.suspend(parking())).toBe(true)
    expect(live(ctx)).toBe(notes)
    expect(built[0].destroyed).toBe(0)
    expect(stopped).toBe(0)
    expect(ctx.timers.has('saveNotesTimeout')).toBe(true)
    expect(ctx.resume(parking())).toBe(true)
    expect(live(ctx)).toBe(notes)

    ctx.unmount('park')
    expect(live(ctx)).toBeUndefined()
    expect(built[0].destroyed).toBe(1)
    expect(built[0].handlers.has('change')).toBe(false)
    expect(stopped).toBe(1)
    expect(ctx.timers.has('saveNotesTimeout')).toBe(false)
  })

  it('models the vendored EasyMDE document keydown pairing', () => {
    expect(easyMdeVendorSource).toContain('easymde v2.21.0')
    expect(easyMdeVendorSource).toContain('document.addEventListener("keydown",this.documentOnKeyDown,!1)')
    expect(easyMdeVendorSource).toContain(
      'cleanup=function(){document.removeEventListener("keydown",this.documentOnKeyDown)}',
    )
    expect(easyMdeVendorSource.split('document.removeEventListener("keydown"')).toHaveLength(2)
  })

  it('releases every editor document keydown across repeated Work mounts (#459)', () => {
    installFakes()
    const ctx = paneOwner('main')
    const keydown = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const started = ctx.generation
      if (cycle > 0) {
        ctx.beginRoute({ name: 'work', params: { workId: 'work-a' } })
        ctx.setEntity('work', { id: 'work-a' })
        expect(ctx.generation).toBeGreaterThan(started)
        ctx.root.innerHTML = '<div class="work-workspace" data-work-id="work-a">' +
          '<div data-prks-role="editor-status"></div><div class="work-notes-editor-wrap">' +
          '<textarea data-prks-role="research-notes-editor"></textarea></div></div>'
      }
      notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ctx.resourceTicket())
    }
    expect(built).toHaveLength(3)
    expect(built.slice(0, 2).map((r) => r.destroyed)).toEqual([1, 1])
    keydown()
    expect(built.map((r) => r.documentKeydowns)).toEqual([0, 0, 1])

    ctx.unmount('park')
    expect(built[2].destroyed).toBe(1)
    keydown()
    expect(built.map((r) => r.documentKeydowns)).toEqual([0, 0, 1])
  })

  it('attaches already suspended when deferred setup lands during warm park', () => {
    installFakes()
    const ctx = paneOwner('main')
    const ticket = ctx.resourceTicket()
    expect(ctx.suspend(parking())).toBe(true)
    notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ticket)
    expect(built).toHaveLength(1)
    const notes = live(ctx)
    expect(notes).toBeTruthy()
    expect(ctx.resume(parking())).toBe(true)
    expect(live(ctx)).toBe(notes)
  })

  it('keeps Main and Secondary editors independent', () => {
    installFakes()
    const main = paneOwner('main')
    const side = paneOwner('side')
    notesWindow.initEasyMDE(main, { id: 'work-a' }, main.resourceTicket())
    notesWindow.initEasyMDE(side, { id: 'work-a' }, side.resourceTicket())
    const sideNotes = live(side)
    expect(built).toHaveLength(2)
    main.unmount('park')
    expect(built[0].destroyed).toBe(1)
    expect(built[1].destroyed).toBe(0)
    expect(live(side)).toBe(sideNotes)
    expect(live(main)).toBeUndefined()
  })

  it('keeps a replaced same-generation editor from marking edits or painting', () => {
    installFakes()
    const ctx = paneOwner('main')
    const ticket = ctx.resourceTicket()
    notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ticket)
    const staleHandler = built[0].handlers.get('change')
    ctx.root.innerHTML = `
      <div class="work-workspace" data-work-id="work-a">
        <div data-prks-role="editor-status">Replacement ready</div>
        <div class="work-notes-editor-wrap">
          <textarea data-prks-role="research-notes-editor"></textarea>
        </div>
      </div>`
    notesWindow.initEasyMDE(ctx, { id: 'work-a' }, ticket)
    expect(built).toHaveLength(2)
    expect(built[0].destroyed).toBe(1)
    const replacement = live(ctx)
    expect(replacement?.editor).not.toBeUndefined()
    built[0].text = 'stale buffer'
    staleHandler?.()
    const status = ctx.root.querySelector('[data-prks-role="editor-status"]') as HTMLElement
    expect(status.textContent).toBe('Replacement ready')
    expect(ctx.ui.workResearchNoteSession).toBeNull()
    expect(ctx.timers.has('saveNotesTimeout')).toBe(false)
    expect(live(ctx)).toBe(replacement)
  })

  it('keeps one owner acknowledgement subscription per route across warm park', () => {
    const listeners: Array<{ fn: (event: unknown) => void; dead: boolean }> = []
    const previous = (window as unknown as { prksSync?: unknown }).prksSync
    ;(window as unknown as { prksSync: unknown }).prksSync = {
      subscribe: (fn: (event: unknown) => void) => {
        const rec = { fn, dead: false }
        listeners.push(rec)
        return () => { rec.dead = true }
      },
      store: { listOperations: async () => [] },
    }
    try {
      notesWindow.eval(workNotesStateSource)
      const bind = (notesWindow as unknown as { prksBindWorkNotesSync: (ctx: WorkCtx) => void }).prksBindWorkNotesSync
      const main = paneOwner('main')
      const side = paneOwner('side')
      bind(main)
      bind(main)
      bind(side)
      // One window-lifetime ACK-proof subscriber plus one per route owner.
      expect(listeners).toHaveLength(3)
      expect(main.getResource('workNotesSyncBound')).toBeUndefined()

      const record = main.getEntity('work') as { id: string; private_notes?: string }
      expect(main.suspend(parking())).toBe(true)
      expect(listeners[0].dead).toBe(false)
      expect(listeners[1].dead).toBe(false)
      listeners[1].fn({
        operation: 'SET_WORK_PRIVATE_NOTE',
        op: { operation: 'SET_WORK_PRIVATE_NOTE', entity_id: 'work-a', payload: { text: 'acknowledged while parked' } },
        acknowledged: { server_revision: 3 },
      })
      expect(record.private_notes).toBe('acknowledged while parked')
      expect(main.resume(parking())).toBe(true)

      main.beginRoute({ name: 'work', params: { workId: 'work-a' } })
      expect(listeners[0].dead).toBe(false)
      expect(listeners[1].dead).toBe(true)
      expect(listeners[2].dead).toBe(false)
      main.setEntity('work', { id: 'work-a' })
      bind(main)
      expect(listeners).toHaveLength(4)
      side.unmount('park')
      expect(listeners[2].dead).toBe(true)
      expect(listeners[3].dead).toBe(false)
      expect(listeners[0].dead).toBe(false)
    } finally {
      ;(window as unknown as { prksSync: unknown }).prksSync = previous
    }
  })
})

