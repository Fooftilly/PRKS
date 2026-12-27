import { nextTick } from 'vue'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import uiSource from '../../../../frontend/js/ui.js?raw'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import editorBaseSource from '../../../../frontend/js/editor-base.js?raw'
import metadataEditorSource from '../../../../frontend/js/work-metadata-editor.js?raw'
import metadataStateSource from '../../../../frontend/js/work-metadata-state.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import sourceEditorSource from '../../../../frontend/js/work-source-editor.js?raw'
import { registerWorkMetadataEditorBridge, resetWorkMetadataEditorForTests } from './metadata-session'

type WorkRecord = {
  id: string
  title: string
  status: string
  doc_type: string
  private_notes?: string
  source_url?: string
}

type MetaUi = {
  rightPanelTab: string
  workDetailsMode: string
  workMetaDraft: Record<string, string> | null
  workMetaBaseline: Record<string, string> | null
  workMetaDraftWorkId: string | null
  workMetaEditSession: number
}

type EditorState = {
  workId: string
  generation: number
  operations: Array<Record<string, unknown>>
  observed: unknown
  error: string | null
  errors?: Record<string, string | null>
  readVersion?: number
  preparing?: Promise<void>
}

type WorkCtx = {
  tabId: string
  generation: number
  ui: MetaUi
  route: { name: string; params?: { workId?: string } } | null
  setEntity: (type: string, value: WorkRecord | null) => void
  getEntity: (type: string) => WorkRecord | null
  getResource: (name: string) => EditorState | null
  resourceTicket: () => unknown
  registerResource: (
    ticket: unknown,
    registration: { kind: string; value: EditorState; suspendable: boolean; dispose: () => void },
  ) => string
  beginRoute: (route: { name: string; params?: { workId?: string } }) => number
}

type RetainSaved = {
  draft: Record<string, string> | null
  baseline: Record<string, string> | null
  session: number
  workId: string | null
}

type LifecycleWindow = {
  eval: (code: string) => void
  prksWorkspaceSnapshot: () => { focusedTabId: string; mainTabId: string }
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => WorkCtx
  prksDestroyAllTabContexts: () => void
  prksBeginWorkMetaSession: (ctx: WorkCtx, work: WorkRecord) => void
  prksEndWorkMetaSession: (ctx: WorkCtx) => void
  prksWorkMetaSessionStill: (ctx: WorkCtx, workId: string, session: number) => boolean
  prksWorkMetaRetainWorkId: (ctx: WorkCtx) => string
  prksRetainWorkMetaEditAcrossRefresh: (ctx: WorkCtx, keep: boolean, saved: RetainSaved) => void
  prksSaveWorkMetadataFields: (workId: string, groupName: string) => Promise<void>
  prksSaveWorkSource: (workId: string) => Promise<void>
  prksResolveWorkMetadataFieldConflict: (opId: string, apply: boolean, groupName: string) => Promise<void>
  prksResolveWorkSourceConflict: (opId: string, apply: boolean) => Promise<void>
  prksVuePresentWorkMetadataEditor: (ctx: WorkCtx, sourceKind: string) => boolean
  prksVueDismissWorkMetadataEditor: () => void
  prksBindWorkMetaDraftEditor: (ctx: WorkCtx, work: WorkRecord) => void
  prksVueSetWorkMetadataFieldError: (field: string, message: string) => void
  prksSync: {
    changed: () => void
    subscribe?: (event: { acknowledged?: unknown; operation?: string; op?: unknown }) => () => void
    store: {
      saveWorkMetadataFields: (workId: string, changes: unknown, observed: unknown) => Promise<void>
      saveWorkSource: (workId: string, source: unknown, observed: unknown) => Promise<void>
      resolveConflict: (opId: string, apply: boolean) => Promise<void>
    }
    resolveConflict?: (op: unknown, choice: string) => Promise<void>
  }
  prksOfflineRuntimeSubscribe: (listener: () => void) => () => void
  prksReadWorkMetadataState: (workId: string) => Promise<{ value: unknown }>
  prksMountWorkMetadataEditor: (ctx: WorkCtx, workId: string, options?: { editing?: boolean }) => void
  prksMountWorkSourceEditor: (ctx: WorkCtx, workId: string, options?: { editing?: boolean }) => void
  prksWorkFieldToCanonical: (field: string, value: string) => string | null
  prksDirtyWorkMetadataFields: () => Record<string, string>
  prksObservedWorkFields: () => Record<string, string>
  prksWorkFieldLimitError: () => string | null
  prksRefreshPendingWorkMetadata: () => Promise<unknown[]>
  prksWorkMetadataFieldOperations: () => unknown[]
  prksPendingWorkMetadataState: () => string
  prksOfflineRuntimeState: () => string
  prksOfflineReconcileWorkField: (ack: unknown) => Promise<boolean>
  prksOfflineMarkEntityChanged: (type: string, id: string) => void
  prksCanonicalWorkSource: (value: string) => { source_url: string; provider: string; provider_id: string } | null
  prksEffectiveWorkSource: (work: WorkRecord) => WorkRecord
  prksWorkSourceOf: (work: unknown) => { source_url: string }
  prksAcknowledgedWorkSource: (data: Record<string, unknown>) => Record<string, unknown>
  prksWorkSourceIdentity: (source: { provider_id?: string; source_url?: string }) => string
  prksWorkSourceConflictIdentity: (result: unknown) => string
  prksOfflineReadEntity: (type: string, id: string) => Promise<{ source: string; value: WorkRecord & { revision?: number; work_id?: string } }>
  prksRefreshPendingWorkSources: () => Promise<unknown[]>
  prksWorkSourceOperations: () => unknown[]
}

const panelWindow = window as unknown as LifecycleWindow

// Each test sets a fake queue; the sync runtime's conflict entry point runs over it and then wakes sync.
let fakeSync: LifecycleWindow['prksSync'] | undefined
Object.defineProperty(panelWindow, 'prksSync', {
  configurable: true,
  get: () => fakeSync,
  set: (value: LifecycleWindow['prksSync'] | undefined) => {
    fakeSync = value && {
      ...value,
      resolveConflict: async (op: unknown, choice: string) => {
        try {
          await value.store.resolveConflict((op as { op_id: string }).op_id, choice === 'apply')
        } finally {
          value.changed()
        }
      },
    }
  },
})

const THUMB_ERROR = 'Enter a page number of 1 or more, or leave it empty for page 1.'
const DATE_ERROR = 'Use dd/mm/yyyy.'

function work(id = 'work-a', title = 'Alpha'): WorkRecord {
  return { id, title, status: 'Not Started', doc_type: 'article', private_notes: '', source_url: '' }
}

function mount(tabId = 'tab-a'): WorkCtx {
  document.body.innerHTML = `<div id="host"></div><div id="panel-content" data-prks-owner-tab-id="${tabId}"></div>`
  panelWindow.prksWorkspaceSnapshot = () => ({ focusedTabId: tabId, mainTabId: tabId })
  const host = document.getElementById('host')
  if (!host) throw new Error('host missing')
  panelWindow.prksMountTabContext(tabId, host)
  const ctx = panelWindow.prksGetTabContext(tabId)
  const record = work()
  ctx.setEntity('work', record)
  ctx.route = { name: 'work', params: { workId: record.id } }
  ctx.ui.rightPanelTab = 'details'
  ctx.ui.workDetailsMode = 'metadata'
  panelWindow.prksBeginWorkMetaSession(ctx, record)
  return ctx
}

function editorState(ctx: WorkCtx, name: string): EditorState {
  const state: EditorState = {
    workId: 'work-a',
    generation: ctx.generation,
    operations: [],
    observed: { fields: { title: 'Alpha' } },
    error: null,
  }
  ctx.registerResource(ctx.resourceTicket(), { kind: name, value: state, suspendable: false, dispose() {} })
  return state
}

beforeAll(() => {
  panelWindow.eval(ownerResourceSource)
  panelWindow.eval(tabContextSource)
  panelWindow.eval(noteSaveSource)
  panelWindow.eval(uiSource)
  panelWindow.eval(syncReconcileSource)
  panelWindow.eval(metadataStateSource)
  panelWindow.eval(editorBaseSource)
  panelWindow.eval(metadataEditorSource)
  panelWindow.eval(sourceEditorSource)
  registerWorkMetadataEditorBridge(window)
})

afterEach(() => {
  resetWorkMetadataEditorForTests()
  panelWindow.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('work metadata editor lifecycle', () => {
  it('does not reuse an edit-session token after route teardown', () => {
    const ctx = mount()
    const first = ctx.ui.workMetaEditSession
    expect(first).toBeGreaterThan(0)
    ctx.beginRoute({ name: 'folders' })
    expect(ctx.ui.workMetaEditSession).toBe(first)
    expect(ctx.ui.workMetaDraft).toBeNull()
    const record = work()
    ctx.setEntity('work', record)
    ctx.ui.workDetailsMode = 'metadata'
    panelWindow.prksBeginWorkMetaSession(ctx, record)
    expect(ctx.ui.workMetaEditSession).toBe(first + 1)
    expect(panelWindow.prksWorkMetaSessionStill(ctx, record.id, first)).toBe(false)
    expect(panelWindow.prksWorkMetaSessionStill(ctx, record.id, first + 1)).toBe(true)
  })

  it('keeps a retained draft when a second render starts with no entity', () => {
    const ctx = mount()
    const record = ctx.getEntity('work')
    if (!record || !ctx.ui.workMetaDraft) throw new Error('session missing')
    ctx.ui.workMetaDraft.title = 'Kept title'
    const saved: RetainSaved = {
      draft: ctx.ui.workMetaDraft,
      baseline: ctx.ui.workMetaBaseline,
      session: ctx.ui.workMetaEditSession,
      workId: ctx.ui.workMetaDraftWorkId,
    }
    ctx.beginRoute({ name: 'work', params: { workId: record.id } })
    panelWindow.prksRetainWorkMetaEditAcrossRefresh(ctx, true, saved)
    ctx.setEntity('work', null)
    expect(panelWindow.prksWorkMetaRetainWorkId(ctx)).toBe(record.id)
    const second: RetainSaved = {
      draft: ctx.ui.workMetaDraft,
      baseline: ctx.ui.workMetaBaseline,
      session: ctx.ui.workMetaEditSession,
      workId: ctx.ui.workMetaDraftWorkId,
    }
    const previousWorkId = panelWindow.prksWorkMetaRetainWorkId(ctx)
    const route = { name: 'work', params: { workId: record.id } }
    ctx.beginRoute(route)
    const sameWork = previousWorkId !== '' && String(route.params.workId) === previousWorkId
    expect(sameWork).toBe(true)
    panelWindow.prksRetainWorkMetaEditAcrossRefresh(ctx, true, second)
    expect(ctx.ui.workMetaDraft?.title).toBe('Kept title')
    expect(ctx.ui.workMetaEditSession).toBe(saved.session)
  })

  it('wakes sync after a durable metadata write even if the session ends', async () => {
    const ctx = mount()
    const baseline = ctx.ui.workMetaBaseline
    if (!baseline || !ctx.ui.workMetaDraft) throw new Error('session missing')
    ctx.ui.workMetaDraft.title = 'New title'
    editorState(ctx, 'workMetadataEditor')
    let changed = 0
    let release: () => void = () => {}
    const write = new Promise<void>((resolve) => {
      release = resolve
    })
    ;(panelWindow as unknown as { PRKS_SYNCED_WORK_FIELD_LABELS: Record<string, string> }).PRKS_SYNCED_WORK_FIELD_LABELS = {}
    panelWindow.prksWorkFieldToCanonical = (_field, value) => value
    panelWindow.prksDirtyWorkMetadataFields = () => ({ title: 'New title' })
    panelWindow.prksObservedWorkFields = () => ({ title: 'Alpha' })
    panelWindow.prksWorkFieldLimitError = () => null
    panelWindow.prksRefreshPendingWorkMetadata = () => Promise.resolve([])
    panelWindow.prksWorkMetadataFieldOperations = () => []
    panelWindow.prksPendingWorkMetadataState = () => 'ready'
    panelWindow.prksOfflineRuntimeState = () => 'online'
    panelWindow.prksSync = {
      changed: () => {
        changed += 1
      },
      store: {
        saveWorkMetadataFields: () => write,
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.resolve(),
      },
    }
    const pending = panelWindow.prksSaveWorkMetadataFields('work-a', 'identity')
    await Promise.resolve()
    panelWindow.prksEndWorkMetaSession(ctx)
    release()
    await pending
    expect(changed).toBe(1)
    expect(baseline.title).toBe('Alpha')
  })

  it('wakes sync after a durable source write even if the session ends', async () => {
    const ctx = mount()
    const baseline = ctx.ui.workMetaBaseline
    if (!baseline || !ctx.ui.workMetaDraft) throw new Error('session missing')
    ctx.ui.workMetaDraft.source_url = 'https://www.youtube.com/watch?v=newvideo1'
    const state = editorState(ctx, 'workSourceEditor')
    state.observed = { revision: 1, identity: 'old' }
    let changed = 0
    let release: () => void = () => {}
    const write = new Promise<void>((resolve) => {
      release = resolve
    })
    panelWindow.prksCanonicalWorkSource = (value) => (
      value ? { source_url: value, provider: 'youtube', provider_id: 'newvideo1' } : null
    )
    panelWindow.prksEffectiveWorkSource = (item) => item
    panelWindow.prksWorkSourceOf = () => ({ source_url: 'https://youtu.be/oldvideo1' })
    panelWindow.prksWorkSourceIdentity = (source) => source.provider_id || source.source_url || ''
    panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
    panelWindow.prksWorkSourceOperations = () => []
    panelWindow.prksSync = {
      changed: () => {
        changed += 1
      },
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => write,
        resolveConflict: () => Promise.resolve(),
      },
    }
    const pending = panelWindow.prksSaveWorkSource('work-a')
    await Promise.resolve()
    panelWindow.prksEndWorkMetaSession(ctx)
    release()
    await pending
    expect(changed).toBe(1)
    expect(baseline.source_url).toBe('')
  })

  it('does not let a stale field-conflict continuation resolve or edit the next session', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workMetadataEditor')
    state.operations = [{
      op_id: 'op-1',
      payload: { field: 'title', value: 'Mine' },
      server_result: {
        code: 'REVISION_CONFLICT',
        current_value: 'Server title',
        current_revision: 2,
      },
      status: 'conflict',
    }]
    let release: (ok: boolean) => void = () => {}
    const reconcile = new Promise<boolean>((resolve) => {
      release = resolve
    })
    let resolved = 0
    panelWindow.prksOfflineReconcileWorkField = () => reconcile
    panelWindow.prksOfflineMarkEntityChanged = () => {}
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => {
          resolved += 1
          return Promise.resolve()
        },
      },
    }
    const pending = panelWindow.prksResolveWorkMetadataFieldConflict('op-1', false, 'identity')
    await Promise.resolve()
    const record = work()
    panelWindow.prksEndWorkMetaSession(ctx)
    ctx.setEntity('work', record)
    ctx.ui.workDetailsMode = 'metadata'
    panelWindow.prksBeginWorkMetaSession(ctx, record)
    if (!ctx.ui.workMetaDraft) throw new Error('new session missing')
    ctx.ui.workMetaDraft.title = 'Fresh'
    state.errors = { identity: 'new-session-error' }
    release(true)
    await pending
    // The edit-session fence is stale after reconciliation, so this continuation
    // returns before prksSync.resolveConflict and does not resolve.
    expect(resolved).toBe(0)
    expect(ctx.getEntity('work')?.title).toBe('Alpha')
    expect(ctx.ui.workMetaDraft.title).toBe('Fresh')
    expect(state.errors.identity).toBe('new-session-error')
  })

  it('resolves a field conflict once when its decision is clicked twice', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workMetadataEditor')
    state.operations = [{
      op_id: 'op-1',
      payload: { field: 'title', value: 'Mine' },
      server_result: { code: 'REVISION_CONFLICT', current_value: 'Server title', current_revision: 2 },
      status: 'conflict',
    }]
    let release: () => void = () => {}
    const resolving = new Promise<void>((resolve) => {
      release = resolve
    })
    let resolved = 0
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => {
          resolved += 1
          return resolved === 1 ? resolving : Promise.reject(new Error('already resolved'))
        },
      },
    }
    const first = panelWindow.prksResolveWorkMetadataFieldConflict('op-1', true, 'identity')
    const second = panelWindow.prksResolveWorkMetadataFieldConflict('op-1', true, 'identity')
    release()
    await Promise.all([first, second])
    expect(resolved).toBe(1)
    expect(state.errors?.identity ?? null).toBeNull()
  })

  it('treats a conflict another tab already resolved as resolved', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workMetadataEditor')
    state.operations = [{
      op_id: 'op-1',
      payload: { field: 'title', value: 'Mine' },
      server_result: { code: 'REVISION_CONFLICT', current_value: 'Server title', current_revision: 2 },
      status: 'conflict',
    }]
    let changed = 0
    panelWindow.prksSync = {
      changed: () => {
        changed += 1
      },
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.reject(Object.assign(new Error('Conflict no longer available.'), {
          prksLocalStoreCode: 'not_conflict',
        })),
      },
    }
    await panelWindow.prksResolveWorkMetadataFieldConflict('op-1', true, 'identity')
    expect(changed).toBe(1)
    expect(state.errors?.identity ?? null).toBeNull()
  })

  it('keeps a newer source base when another tab already resolved the conflict', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workSourceEditor') as EditorState & { acknowledged?: unknown }
    const observed = { revision: 5, identity: 'newer' }
    const acknowledged = { source_url: 'https://youtu.be/newer' }
    state.observed = observed
    state.acknowledged = acknowledged
    state.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/mine' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/old' },
      status: 'conflict',
    }]
    let reads = 0
    panelWindow.prksWorkSourceConflictIdentity = () => 'old'
    panelWindow.prksOfflineReadEntity = async () => {
      reads += 1
      return { source: 'unavailable', value: null as unknown as WorkRecord }
    }
    panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
    panelWindow.prksWorkSourceOperations = () => []
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.reject(Object.assign(new Error('Conflict no longer available.'), {
          prksLocalStoreCode: 'not_conflict',
        })),
      },
    }
    await panelWindow.prksResolveWorkSourceConflict('src-1', true)
    expect(reads).toBe(1)
    expect(state.observed).toBe(observed)
    expect(state.acknowledged).toBe(acknowledged)
    expect(state.error).toBeNull()
  })

  it('keeps the held source base when another tab already used the server source', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workSourceEditor')
    const observed = { revision: 5, identity: 'newer' }
    state.observed = observed
    state.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/mine' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/old' },
      status: 'conflict',
    }]
    panelWindow.prksOfflineMarkEntityChanged = () => {}
    panelWindow.prksOfflineReadEntity = async () => ({ source: 'unavailable', value: null as unknown as WorkRecord })
    panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
    panelWindow.prksWorkSourceOperations = () => []
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.reject(Object.assign(new Error('Conflict no longer available.'), {
          prksLocalStoreCode: 'not_conflict',
        })),
      },
    }
    await panelWindow.prksResolveWorkSourceConflict('src-1', false)
    expect(state.observed).toBe(observed)
    expect(state.error).toBeNull()
  })

  it('keeps an unsaved source draft and its base when another tab already resolved the conflict', async () => {
    const ctx = mount()
    if (!ctx.ui.workMetaDraft) throw new Error('draft missing')
    ctx.ui.workMetaDraft.source_url = 'https://youtu.be/draft'
    const state = editorState(ctx, 'workSourceEditor')
    state.observed = { revision: 5, identity: 'newer' }
    state.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/mine' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/old' },
      status: 'conflict',
    }]
    const server = {
      work_id: 'work-a', revision: 6, source_kind: 'video', provider: 'youtube',
      provider_id: 'server1', source_url: 'https://youtu.be/server1',
    }
    panelWindow.prksOfflineReadEntity = async (type: string) => (type === 'work-source-state'
      ? { source: 'server', value: server as unknown as WorkRecord }
      : { source: 'server', value: work() })
    panelWindow.prksAcknowledgedWorkSource = (data) => ({ source_url: data.source_url })
    panelWindow.prksWorkSourceOf = (value) => ({ source_url: String((value as { source_url?: string }).source_url ?? '') })
    panelWindow.prksWorkSourceIdentity = (source) => source.source_url || ''
    panelWindow.prksEffectiveWorkSource = (item) => item
    panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
    panelWindow.prksWorkSourceOperations = () => []
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.reject(Object.assign(new Error('Conflict no longer available.'), {
          prksLocalStoreCode: 'not_conflict',
        })),
      },
    }
    await panelWindow.prksResolveWorkSourceConflict('src-1', true)
    expect(ctx.ui.workMetaDraft.source_url).toBe('https://youtu.be/draft')
    expect(state.observed).toEqual({ revision: 5, identity: 'https://youtu.be/server1' })
    expect(state.error).toBeNull()
  })

  it('resolves a source conflict once when its decision is clicked twice', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workSourceEditor')
    state.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/old' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/new' },
      status: 'conflict',
    }]
    let release: () => void = () => {}
    const resolving = new Promise<void>((resolve) => {
      release = resolve
    })
    let resolved = 0
    panelWindow.prksWorkSourceConflictIdentity = () => 'server'
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => {
          resolved += 1
          return resolved === 1 ? resolving : Promise.reject(new Error('already resolved'))
        },
      },
    }
    const first = panelWindow.prksResolveWorkSourceConflict('src-1', true)
    const second = panelWindow.prksResolveWorkSourceConflict('src-1', true)
    release()
    await Promise.all([first, second])
    expect(resolved).toBe(1)
    expect(state.error).toBeNull()
  })

  it('does not let a stale source discard adopt a re-read into the next session', async () => {
    const ctx = mount()
    const state = editorState(ctx, 'workSourceEditor')
    state.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/old' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/new' },
      status: 'conflict',
    }]
    let release: () => void = () => {}
    const resolving = new Promise<void>((resolve) => {
      release = resolve
    })
    let resolved = 0
    panelWindow.prksOfflineMarkEntityChanged = () => {}
    panelWindow.prksWorkSourceOf = () => ({ source_url: '' })
    panelWindow.prksWorkSourceIdentity = () => 'adopted'
    panelWindow.prksOfflineReadEntity = async () => ({
      source: 'server',
      value: { id: 'work-a', title: 'Adopted', status: 'Not Started', doc_type: 'article', revision: 4, work_id: 'work-a' },
    })
    panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
    panelWindow.prksWorkSourceOperations = () => []
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => {
          resolved += 1
          return resolving
        },
      },
    }
    const pending = panelWindow.prksResolveWorkSourceConflict('src-1', false)
    await Promise.resolve()
    const record = work()
    panelWindow.prksEndWorkMetaSession(ctx)
    ctx.setEntity('work', record)
    ctx.ui.workDetailsMode = 'metadata'
    panelWindow.prksBeginWorkMetaSession(ctx, record)
    state.error = 'fresh-error'
    release()
    await pending
    expect(resolved).toBe(1)
    expect(ctx.getEntity('work')?.title).toBe('Alpha')
    expect(state.error).toBe('fresh-error')
  })

  it('keeps a repeated thumb-page error when Vue owns the error text', async () => {
    const ctx = mount()
    const panel = document.getElementById('panel-content')
    if (!panel) throw new Error('panel missing')
    panel.innerHTML = '<div data-prks-role="work-metadata-editor-anchor"></div>'
    expect(panelWindow.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
    await nextTick()
    editorState(ctx, 'workMetadataEditor')
    panelWindow.prksWorkFieldToCanonical = (field, value) => (field === 'thumb_page' ? null : value)
    panelWindow.prksObservedWorkFields = () => ({})
    panelWindow.prksRefreshPendingWorkMetadata = () => Promise.resolve([])
    panelWindow.prksWorkMetadataFieldOperations = () => []
    panelWindow.prksPendingWorkMetadataState = () => 'ready'
    panelWindow.prksOfflineRuntimeState = () => 'online'
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => Promise.resolve(),
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.resolve(),
      },
    }
    if (!ctx.ui.workMetaDraft) throw new Error('draft missing')
    ctx.ui.workMetaDraft.thumb_page = '0'
    await panelWindow.prksSaveWorkMetadataFields('work-a', 'bib')
    await nextTick()
    const error = document.getElementById('meta-thumb-page-error')
    expect(error?.textContent).toBe(THUMB_ERROR)
    ctx.ui.workMetaDraft.thumb_page = '-1'
    await panelWindow.prksSaveWorkMetadataFields('work-a', 'bib')
    await nextTick()
    expect(document.getElementById('meta-thumb-page-error')?.textContent).toBe(THUMB_ERROR)
  })

  it('clears only a published-date error when that field is edited', async () => {
    const ctx = mount()
    const record = ctx.getEntity('work')
    const panel = document.getElementById('panel-content')
    if (!record || !panel) throw new Error('panel missing')
    panel.innerHTML = '<div data-prks-role="work-metadata-editor-anchor"></div>'
    expect(panelWindow.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
    await nextTick()
    panelWindow.prksBindWorkMetaDraftEditor(ctx, record)
    editorState(ctx, 'workMetadataEditor')
    panelWindow.prksWorkFieldToCanonical = (field, value) => (
      field === 'published_date' && value !== '' ? null : value
    )
    panelWindow.prksObservedWorkFields = () => ({})
    panelWindow.prksRefreshPendingWorkMetadata = () => Promise.resolve([])
    panelWindow.prksWorkMetadataFieldOperations = () => []
    panelWindow.prksPendingWorkMetadataState = () => 'ready'
    panelWindow.prksOfflineRuntimeState = () => 'online'
    let enqueued = 0
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: () => {
          enqueued += 1
          return Promise.resolve()
        },
        saveWorkSource: () => Promise.resolve(),
        resolveConflict: () => Promise.resolve(),
      },
    }
    if (!ctx.ui.workMetaDraft) throw new Error('draft missing')
    const originalSet = panelWindow.prksVueSetWorkMetadataFieldError
    const dateClears: Array<[string, string]> = []
    panelWindow.prksVueSetWorkMetadataFieldError = (field, message) => {
      if (!message) dateClears.push([field, message])
      originalSet(field, message)
    }
    try {
      ctx.ui.workMetaDraft.published_date = '31/02/2026'
      await panelWindow.prksSaveWorkMetadataFields('work-a', 'bib')
      await nextTick()
      const date = document.getElementById('meta-date')
      expect(date).toBeInstanceOf(HTMLInputElement)
      expect(document.getElementById('meta-date-error')?.textContent).toBe(DATE_ERROR)
      const input = date as HTMLInputElement
      dateClears.length = 0
      input.value = '01/01/2020'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      expect(dateClears).toEqual([['published_date', '']])
      await nextTick()
      expect(document.getElementById('meta-date-error')?.textContent).toBe('')
      expect(input.getAttribute('aria-invalid')).not.toBe('true')

      panelWindow.prksWorkFieldToCanonical = (field, value) => (field === 'thumb_page' ? null : value)
      ctx.ui.workMetaDraft.published_date = ''
      ctx.ui.workMetaDraft.thumb_page = '0'
      await panelWindow.prksSaveWorkMetadataFields('work-a', 'bib')
      await nextTick()
      const thumb = document.getElementById('meta-thumb-page')
      expect(thumb).toBeInstanceOf(HTMLInputElement)
      expect(document.getElementById('meta-thumb-page-error')?.textContent).toBe(THUMB_ERROR)
      dateClears.length = 0
      input.value = '02/02/2021'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      expect(dateClears).toEqual([['published_date', '']])
      await nextTick()
      expect(document.getElementById('meta-thumb-page-error')?.textContent).toBe(THUMB_ERROR)
      expect((thumb as HTMLInputElement).getAttribute('aria-invalid')).toBe('true')
      expect(document.getElementById('meta-date-error')?.textContent).toBe('')
      expect(enqueued).toBe(0)
    } finally {
      panelWindow.prksVueSetWorkMetadataFieldError = originalSet
    }
  })

  it('keeps the newer observed base when an older metadata read rejects', async () => {
    const ctx = mount()
    const older = deferred<{ value: { fields: { doi: string } } }>()
    const newer = deferred<{ value: { fields: { doi: string } } }>()
    let calls = 0
    let paints = 0
    installEditorRuntime()
    panelWindow.prksReadWorkMetadataState = () => {
      calls += 1
      return calls === 1 ? older.promise : newer.promise
    }
    panelWindow.prksRefreshPendingWorkMetadata = () => {
      paints += 1
      return Promise.resolve([])
    }
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    const state = ctx.getResource('workMetadataEditor')
    const firstPrepare = state?.preparing
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    const secondPrepare = state?.preparing
    if (!state || !firstPrepare || !secondPrepare) throw new Error('metadata read missing')
    newer.resolve({ value: { fields: { doi: 'Newer doi' } } })
    await secondPrepare
    expect(state.observed).toMatchObject({ fields: { doi: 'Newer doi' } })
    const paintsAfterNewer = paints
    older.reject(new Error('stale metadata read'))
    await firstPrepare
    expect(state.observed).toMatchObject({ fields: { doi: 'Newer doi' } })
    expect(paints).toBe(paintsAfterNewer)
  })

  it('keeps the newer observed source when an older source read rejects', async () => {
    const ctx = mount()
    installEditorRuntime()
    panelWindow.prksWorkSourceOf = record => {
      const source = record as { source_url?: string }
      return { source_url: String(source.source_url || '') }
    }
    panelWindow.prksWorkSourceIdentity = source => source.source_url || ''
    const reads: Array<ReturnType<typeof deferred<{ source: string; value: WorkRecord & { revision?: number; work_id?: string } }>>> = []
    let paints = 0
    panelWindow.prksOfflineReadEntity = () => {
      const gate = deferred<{ source: string; value: WorkRecord & { revision?: number; work_id?: string } }>()
      reads.push(gate)
      return gate.promise
    }
    panelWindow.prksRefreshPendingWorkSources = () => {
      paints += 1
      return Promise.resolve([])
    }
    panelWindow.prksMountWorkSourceEditor(ctx, 'work-a', { editing: true })
    const state = ctx.getResource('workSourceEditor')
    const firstPrepare = state?.preparing
    panelWindow.prksMountWorkSourceEditor(ctx, 'work-a', { editing: true })
    const secondPrepare = state?.preparing
    if (!state || !firstPrepare || !secondPrepare) throw new Error('source read missing')
    // One source-state read each: the revision with its source.
    expect(reads.length).toBe(2)
    const newerWork = work()
    newerWork.source_url = 'https://example.test/newer'
    const videoSource = { source_kind: 'video', provider: 'youtube', provider_id: 'newer' }
    reads[1].resolve({ source: 'server', value: { ...newerWork, revision: 7, work_id: 'work-a', ...videoSource } })
    await secondPrepare
    expect(reads.length).toBe(2)
    expect(state.observed).toEqual({ revision: 7, identity: 'https://example.test/newer' })
    const paintsAfterNewer = paints
    reads[0].reject(new Error('stale source read'))
    await firstPrepare
    expect(state.observed).toEqual({ revision: 7, identity: 'https://example.test/newer' })
    expect(paints).toBe(paintsAfterNewer)
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function installEditorRuntime() {
  panelWindow.prksSync = {
    changed: () => {},
    subscribe: () => () => {},
    store: {
      saveWorkMetadataFields: () => Promise.resolve(),
      saveWorkSource: () => Promise.resolve(),
      resolveConflict: () => Promise.resolve(),
    },
  }
  panelWindow.prksOfflineRuntimeSubscribe = () => () => {}
  panelWindow.prksRefreshPendingWorkMetadata = () => Promise.resolve([])
  panelWindow.prksWorkMetadataFieldOperations = () => []
  panelWindow.prksPendingWorkMetadataState = () => 'ready'
  panelWindow.prksOfflineRuntimeState = () => 'online'
  panelWindow.prksRefreshPendingWorkSources = () => Promise.resolve([])
  panelWindow.prksWorkSourceOperations = () => []
  panelWindow.prksAcknowledgedWorkSource = data => ({
    source_kind: data.source_kind,
    provider: data.provider,
    provider_id: data.provider_id,
    source_url: data.source_url,
    thumb_url: data.thumb_url,
    urldate: data.urldate,
  })
}

describe('one Save of an edit session', () => {
  type Write = { group: string; changes: unknown; base: unknown }

  /** The editor of `work-a` with `draft` typed, over a store whose writes wait for `answer`. */
  function typing(draft: Record<string, string>, dirty: Record<string, string> = draft) {
    installEditorRuntime()
    const ctx = mount()
    const metadata = editorState(ctx, 'workMetadataEditor')
    const source = editorState(ctx, 'workSourceEditor')
    source.observed = { revision: 1, identity: 'old' }
    Object.assign(ctx.ui.workMetaDraft!, draft)
    const writes: Write[] = []
    const answer = deferred<void>()
    const write = (group: string) => (_id: string, changes: unknown, base: unknown) => {
      writes.push({ group, changes, base })
      return answer.promise
    }
    panelWindow.prksSync = {
      changed: () => {},
      store: {
        saveWorkMetadataFields: write('metadata'),
        saveWorkSource: write('source'),
        resolveConflict: () => answer.promise,
      },
    }
    panelWindow.prksWorkFieldToCanonical = (_field, value) => value
    panelWindow.prksDirtyWorkMetadataFields = () => dirty
    panelWindow.prksObservedWorkFields = () => ({ title: 'Alpha' })
    panelWindow.prksWorkFieldLimitError = () => null
    panelWindow.prksCanonicalWorkSource = (value) => ({ source_url: value, provider: 'youtube', provider_id: value })
    panelWindow.prksWorkSourceIdentity = (item) => item.provider_id || ''
    panelWindow.prksEffectiveWorkSource = (item) => item
    return { ctx, metadata, source, writes, answer }
  }

  const save = {
    metadata: () => panelWindow.prksSaveWorkMetadataFields('work-a', 'identity'),
    source: () => panelWindow.prksSaveWorkSource('work-a'),
  }

  /** Another tab takes the shared panel; the edit session of this one goes on. */
  function showOtherTab() {
    document.getElementById('panel-content')!.dataset.prksOwnerTabId = 'tab-b'
  }

  it('counts a field as saved when the write lands after another tab took the panel', async () => {
    const { ctx, metadata, answer } = typing({ title: 'New title' })
    metadata.errors = { identity: 'Shown before' }
    const pending = save.metadata()
    showOtherTab()
    answer.resolve()
    await pending
    expect(ctx.ui.workMetaBaseline?.title).toBe('New title')
    expect(metadata.errors.identity).toBe('Shown before')
  })

  it('counts a typed value as saved when it is only another spelling of the stored one', async () => {
    const { ctx, answer } = typing({ title: ' Alpha ' }, {})
    answer.resolve()
    await save.metadata()
    expect(ctx.ui.workMetaBaseline?.title).toBe(' Alpha ')
  })

  it.each(['metadata', 'source'] as const)('writes no %s when the session ends while its base is read', async (group) => {
    const editor = typing({ title: 'New title', source_url: 'newvideo1' })
    const base = deferred<void>()
    editor[group].preparing = base.promise
    const pending = save[group]()
    panelWindow.prksEndWorkMetaSession(editor.ctx)
    base.resolve()
    await pending
    expect(editor.writes).toEqual([])
  })

  it('measures a field against the revision of the open Work', async () => {
    const { ctx, writes, answer } = typing({ title: 'New title' })
    const pinned = { title: { value: 'Alpha', revision: 4 } }
    panelWindow.prksObservedWorkFields = ((_state: unknown, record: unknown) =>
      (record === ctx.getEntity('work') ? pinned : {})) as LifecycleWindow['prksObservedWorkFields']
    answer.resolve()
    await save.metadata()
    expect(writes).toEqual([{ group: 'metadata', changes: { title: 'New title' }, base: pinned }])
  })

  it('adopts no server source when the session ends while that source is read', async () => {
    const { ctx, source, answer } = typing({})
    source.operations = [{
      op_id: 'src-1',
      payload: { source: { url: 'https://youtu.be/mine' } },
      server_result: { code: 'SOURCE_REVISION_CONFLICT', current_revision: 4, current_preview: 'https://youtu.be/old' },
      status: 'conflict',
    }]
    const read = deferred<{ source: string; value: WorkRecord }>()
    const asked = deferred<void>()
    panelWindow.prksOfflineReadEntity = (type: string) => {
      if (type === 'work-source-state') asked.resolve()
      return read.promise
    }
    panelWindow.prksAcknowledgedWorkSource = (item) => item
    answer.resolve()
    const pending = panelWindow.prksResolveWorkSourceConflict('src-1', false)
    await asked.promise
    panelWindow.prksEndWorkMetaSession(ctx)
    read.resolve({ source: 'server', value: { ...work(), work_id: 'work-a', revision: 4, source_kind: 'video', provider: 'youtube',
      provider_id: 'server1', source_url: 'https://youtu.be/server1' } as unknown as WorkRecord })
    await pending
    expect(source.observed).toBeNull()
    expect(ctx.getEntity('work')?.source_url).toBe(work().source_url)
  })

  it('says that the field still syncs when the queue is busy with it, and that the save failed otherwise', async () => {
    const busy = typing({ title: 'New title' })
    busy.answer.reject(Object.assign(new Error('busy'), { prksLocalStoreCode: 'scope_busy' }))
    await save.metadata()
    const waiting = busy.metadata.errors?.identity
    expect(waiting).toContain('syncing')
    expect(busy.ctx.ui.workMetaBaseline?.title).toBe('Alpha')
    panelWindow.prksDestroyAllTabContexts()
    const failed = typing({ title: 'New title' })
    failed.answer.reject(new Error('disk'))
    await save.metadata()
    expect(failed.metadata.errors?.identity).toBeTruthy()
    expect(failed.metadata.errors?.identity).not.toBe(waiting)
  })

  it('leaves the message of the next session alone when an older decision lands', async () => {
    const { ctx, metadata, answer } = typing({})
    metadata.operations = [{
      op_id: 'op-1',
      payload: { field: 'title', value: 'Mine' },
      server_result: { code: 'REVISION_CONFLICT', current_value: 'Server title', current_revision: 2 },
      status: 'conflict',
    }]
    const pending = panelWindow.prksResolveWorkMetadataFieldConflict('op-1', true, 'identity')
    panelWindow.prksEndWorkMetaSession(ctx)
    metadata.errors = { identity: 'fresh-error' }
    answer.resolve()
    await pending
    expect(metadata.errors.identity).toBe('fresh-error')
  })

  it('keeps the newer observed base when an older metadata read answers late', async () => {
    installEditorRuntime()
    const ctx = mount()
    const reads = [deferred<{ value: unknown }>(), deferred<{ value: unknown }>()]
    let calls = 0
    panelWindow.prksReadWorkMetadataState = () => reads[calls++].promise
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    const state = ctx.getResource('workMetadataEditor')!
    const older = state.preparing
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    reads[1].resolve({ value: { fields: { doi: 'Newer doi' } } })
    await state.preparing
    reads[0].resolve({ value: { fields: { doi: 'Older doi' } } })
    await older
    expect(state.observed).toMatchObject({ fields: { doi: 'Newer doi' } })
  })
})

describe('work metadata ACK corrections (#1425)', () => {
  type Ack = { code: string; work_id: string; field: string; value: string; server_revision: number; changed: boolean }
  type Fields = Record<string, { value?: string; revision: number }>
  type AckWindow = {
    prksApplyWorkMetadataEntityAck: (ctx: WorkCtx, ack: Ack, op: unknown) => void
    prksEffectiveMetadataAck: (data: Ack) => Ack
    prksMetadataStateAckPatch: (field: string, revision: number, value: string) => { value: string; revision: number }
    prksVueWorkMetadataEditorOwns: (ctx: WorkCtx) => boolean
  }
  const ackWindow = window as unknown as AckWindow
  const ack = (field: string, value: string, revision: number): Ack =>
    ({ code: 'ACKNOWLEDGED', work_id: 'work-a', field, value, server_revision: revision, changed: true })

  /* Each corrective Work read waits until the test answers it. */
  let workReads: ReturnType<typeof deferred<{ source: string; value: WorkRecord }>>[] = []
  let serverFields: Fields = {}

  async function settle() {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  function installReads() {
    workReads = []
    panelWindow.prksOfflineReadEntity = (() => {
      const read = deferred<{ source: string; value: WorkRecord }>()
      workReads.push(read)
      return read.promise
    }) as unknown as LifecycleWindow['prksOfflineReadEntity']
    panelWindow.prksReadWorkMetadataState = (() =>
      Promise.resolve({ source: 'server', value: { work_id: 'work-a', fields: { ...serverFields } } })) as
      unknown as LifecycleWindow['prksReadWorkMetadataState']
    ackWindow.prksEffectiveMetadataAck = (data) => data
    ackWindow.prksMetadataStateAckPatch = (_field, revision, value) => ({ value, revision })
  }

  it("keeps a draft's byte-limited base across a remount and a same-route refresh", async () => {
    const ctx = mount()
    installEditorRuntime()
    installReads()
    const at = (title: string, revision: number) => ({ ...work(), title,
      field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: revision } }) as unknown as WorkRecord
    type Base = { fields: Fields }
    const observedTitle = () => (ctx.getResource('workMetadataEditor')?.observed as Base).fields.title
    ctx.setEntity('work', at('Old', 1))
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    ctx.ui.workMetaDraft!.title = 'Mine'
    ctx.setEntity('work', at('Other device', 3))
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect(observedTitle()).toEqual({ value: 'Old', revision: 1 })

    const ui = ctx.ui as MetaUi & { workMetaDetailBase?: unknown }
    const saved = { draft: ui.workMetaDraft, baseline: ui.workMetaBaseline, session: ui.workMetaEditSession,
      workId: ui.workMetaDraftWorkId, detailBase: ui.workMetaDetailBase }
    ctx.beginRoute({ name: 'work', params: { workId: 'work-a' } })
    panelWindow.prksRetainWorkMetaEditAcrossRefresh(ctx, true, saved as RetainSaved)
    ctx.setEntity('work', at('Other device', 3))
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect(ctx.ui.workMetaDraft?.title).toBe('Mine')
    expect(observedTitle()).toEqual({ value: 'Old', revision: 1 })
  })

  it('moves the session pin on an own ACK that lands while the first read is pending', async () => {
    const ctx = mount()
    installEditorRuntime()
    installReads()
    let listener: ((event: unknown) => void) | null = null
    panelWindow.prksSync.subscribe = ((fn: (event: unknown) => void) => {
      listener = fn
      return () => {}
    }) as never
    type StateRead = { source: string; value: { work_id: string; fields: Fields } }
    const reads: ReturnType<typeof deferred<StateRead>>[] = []
    panelWindow.prksReadWorkMetadataState = (() => {
      const read = deferred<StateRead>()
      reads.push(read)
      return read.promise
    }) as unknown as LifecycleWindow['prksReadWorkMetadataState']
    const answer = (): StateRead => ({ source: 'server', value: { work_id: 'work-a', fields: {} } })
    ctx.setEntity('work', { ...work(), title: 'Old',
      field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 1 } } as unknown as WorkRecord)
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    expect(reads.length).toBe(1)
    const answerAll = async () => {
      reads.forEach((read) => read.resolve(answer()))
      workReads.forEach((read) => read.resolve({ source: 'server', value: { ...work(), title: 'Mine',
        field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 2 } } as unknown as WorkRecord }))
      await settle()
    }
    listener!({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    await answerAll()
    type Base = { fields: Fields }
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Mine', revision: 2 })
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await answerAll()
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Mine', revision: 2 })
  })

  it('lets the first read finish when a superseded ACK lands during it', async () => {
    const ctx = mount()
    installEditorRuntime()
    installReads()
    let listener: ((event: unknown) => void) | null = null
    panelWindow.prksSync.subscribe = ((fn: (event: unknown) => void) => {
      listener = fn
      return () => {}
    }) as never
    type StateRead = { source: string; value: { work_id: string; fields: Fields } }
    const reads: ReturnType<typeof deferred<StateRead>>[] = []
    panelWindow.prksReadWorkMetadataState = (() => {
      const read = deferred<StateRead>()
      reads.push(read)
      return read.promise
    }) as unknown as LifecycleWindow['prksReadWorkMetadataState']
    ctx.setEntity('work', { ...work(), title: 'Theirs',
      field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 3 } } as unknown as WorkRecord)
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    listener!({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    expect(reads.length).toBe(1)
    reads[0]!.resolve({ source: 'server', value: { work_id: 'work-a', fields: {} } })
    await settle()
    const state = ctx.getResource('workMetadataEditor')
    expect((state?.observed as { fields: Fields }).fields.title).toEqual({ value: 'Theirs', revision: 3 })
    expect(ctx.getEntity('work')?.title).toBe('Theirs')
  })

  it('disables a field without a revision and recovers it from a fresh Work', async () => {
    const { ctx, state } = await openEditor()
    type Base = { fields: Fields }
    const title = () => (ctx.getResource('workMetadataEditor')?.observed as Base).fields.title
    const input = () => document.querySelector<HTMLInputElement>('[data-prks-work-field="title"]')
    expect(title()).toEqual({ value: 'Alpha', revision: null })
    await settle()
    expect(input()?.disabled).toBe(true)
    expect(state).toBe(ctx.getResource('workMetadataEditor'))
    ctx.setEntity('work', { ...work(), title: 'Alpha',
      field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 4 } } as unknown as WorkRecord)
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    await settle()
    expect(title()).toEqual({ value: 'Alpha', revision: 4 })
    expect(input()?.disabled).toBe(false)
  })

  it('recovers the acknowledged pair under a pending edit without touching the form', async () => {
    const { ctx } = await openEditor()
    type Base = { fields: Fields }
    const pending = (panelWindow as unknown as { prksSetPendingWorkMetadata: (rows: unknown[]) => void })
      .prksSetPendingWorkMetadata
    pending([{ operation: 'SET_WORK_METADATA_FIELD', entity_type: 'work', entity_id: 'work-a',
      status: 'pending', payload: { field: 'title', value: 'Saved offline' } }])
    try {
      ctx.ui.workMetaDraft!.title = 'Saved offline'
      ctx.ui.workMetaBaseline!.title = 'Saved offline'
      ctx.setEntity('work', { ...work(), title: 'Server',
        field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 1 } } as unknown as WorkRecord)
      panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
      await ctx.getResource('workMetadataEditor')?.preparing
      expect(ctx.ui.workMetaDraft?.title).toBe('Saved offline')
      expect(ctx.ui.workMetaBaseline?.title).toBe('Saved offline')
      expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
        .toEqual({ value: 'Server', revision: 1 })
    } finally {
      pending([])
    }
  })

  it('keeps an unknown base for a dirty draft', async () => {
    const { ctx } = await openEditor()
    type Base = { fields: Fields }
    ctx.ui.workMetaDraft!.title = 'Typed'
    ctx.setEntity('work', { ...work(), title: 'Theirs',
      field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 4 } } as unknown as WorkRecord)
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Alpha', revision: null })
    expect(ctx.ui.workMetaDraft?.title).toBe('Typed')
  })

  it('a correction displaced by a later field ACK still lands', async () => {
    const ctx = mount()
    installEditorRuntime()
    installReads()
    ackWindow.prksApplyWorkMetadataEntityAck(ctx, ack('title', 'Mine', 2), null)
    ackWindow.prksApplyWorkMetadataEntityAck(ctx, ack('status', 'Reading', 3), null)
    await settle()
    expect(workReads.length).toBe(2)
    const server = { ...work(), title: 'Theirs', status: 'Completed' }
    workReads.forEach((read) => read.resolve({ source: 'server', value: { ...server } }))
    await settle()
    expect(ctx.getEntity('work')?.title).toBe('Theirs')
    expect(ctx.getEntity('work')?.status).toBe('Completed')
  })

  it('compares and patches thumb_page as the Work holds it', async () => {
    const ctx = mount()
    installEditorRuntime()
    installReads()
    const entityWindow = window as unknown as { prksWorkFieldToEntity?: (field: string, value: string) => unknown }
    entityWindow.prksWorkFieldToEntity = (field, value) => (field === 'thumb_page' ? Number(value) : value)
    try {
      ctx.setEntity('work', { ...work(), thumb_page: 3 } as unknown as WorkRecord)
      ackWindow.prksApplyWorkMetadataEntityAck(ctx, ack('thumb_page', '3', 2), null)
      ackWindow.prksApplyWorkMetadataEntityAck(ctx, ack('thumb_page', '4', 3), null)
      await settle()
      expect(workReads.length).toBe(1)
      expect((ctx.getEntity('work') as unknown as { thumb_page: unknown }).thumb_page).toBe(4)
    } finally {
      delete entityWindow.prksWorkFieldToEntity
    }
  })

  async function openEditor() {
    const ctx = mount()
    installEditorRuntime()
    let listener: ((event: unknown) => void) | null = null
    panelWindow.prksSync.subscribe = ((fn: (event: unknown) => void) => {
      listener = fn
      return () => {}
    }) as never
    let paints = 0
    panelWindow.prksRefreshPendingWorkMetadata = () => {
      paints += 1
      return Promise.resolve([])
    }
    serverFields = { title: { value: 'Alpha', revision: 1 } }
    installReads()
    const panel = document.getElementById('panel-content')
    if (!panel) throw new Error('panel missing')
    panel.innerHTML = '<div data-prks-role="work-metadata-editor-anchor"></div>'
    expect(panelWindow.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
    await nextTick()
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    const state = ctx.getResource('workMetadataEditor')
    await state?.preparing
    expect(ackWindow.prksVueWorkMetadataEditorOwns(ctx)).toBe(true)
    const deliver = (event: unknown) => listener?.(event)
    return { ctx, state: state!, deliver, paints: () => paints }
  }

  /* Title is byte-limited: a correction pairs it with the revision on the fresh Work. */
  const theirsAt3 = { field_revisions: { abstract: 0, author_text: 0, source_url: 0, title: 3 } }

  it('repaints a clean form with the corrected field and moves its base with it', async () => {
    const { ctx, state, deliver, paints } = await openEditor()
    serverFields = { title: { value: 'Theirs', revision: 3 } }
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    expect(ctx.ui.workMetaDraft?.title).toBe('Mine')
    await settle()
    const before = paints()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs', ...theirsAt3 } })
    await settle()
    expect(ctx.getEntity('work')?.title).toBe('Theirs')
    expect(ctx.ui.workMetaDraft?.title).toBe('Theirs')
    expect(ctx.ui.workMetaBaseline?.title).toBe('Theirs')
    expect((state.observed as { fields: Fields }).fields.title).toEqual({ value: 'Theirs', revision: 3 })
    expect(paints()).toBeGreaterThan(before)
  })

  it('keeps typed text and the base it was typed on', async () => {
    const { ctx, state, deliver } = await openEditor()
    serverFields = { title: { value: 'Theirs', revision: 3 } }
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    ctx.ui.workMetaDraft!.title = 'Typed'
    await settle()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs' } })
    await settle()
    expect(ctx.getEntity('work')?.title).toBe('Theirs')
    expect(ctx.ui.workMetaDraft?.title).toBe('Typed')
    expect((state.observed as { fields: Fields }).fields.title).toEqual({ value: 'Mine', revision: 2 })
  })

  it('leaves the base of a focused field the correction did not reach', async () => {
    const { ctx, state, deliver } = await openEditor()
    serverFields = { title: { value: 'Theirs', revision: 3 } }
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    const input = document.querySelector<HTMLInputElement>('[data-prks-work-field="title"]')
    if (!input) throw new Error('title input missing')
    input.focus()
    input.dispatchEvent(new FocusEvent('focus'))
    await settle()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs' } })
    await settle()
    expect(ctx.ui.workMetaDraft?.title).toBe('Mine')
    expect((state.observed as { fields: Fields }).fields.title).toEqual({ value: 'Mine', revision: 2 })
  })

  it('keeps the base of a retained dirty draft corrected while its editor is unfocused', async () => {
    const { ctx, deliver } = await openEditor()
    type Base = { fields: Fields }
    serverFields = { title: { value: 'Theirs', revision: 3 } }
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    ctx.ui.workMetaDraft!.title = 'My next edit'
    panelWindow.prksVueDismissWorkMetadataEditor()
    expect(ackWindow.prksVueWorkMetadataEditorOwns(ctx)).toBe(false)
    await settle()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs', ...theirsAt3 } })
    await settle()
    expect(ctx.getEntity('work')?.title).toBe('Theirs')
    expect(panelWindow.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
    await nextTick()
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect(ctx.ui.workMetaDraft?.title).toBe('My next edit')
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Mine', revision: 2 })
  })

  it('moves a retained clean draft with its base while its editor is unfocused', async () => {
    const { ctx, deliver } = await openEditor()
    type Base = { fields: Fields }
    serverFields = { title: { value: 'Theirs', revision: 3 } }
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    panelWindow.prksVueDismissWorkMetadataEditor()
    await settle()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs', ...theirsAt3 } })
    await settle()
    expect(ctx.ui.workMetaDraft?.title).toBe('Theirs')
    expect(ctx.ui.workMetaBaseline?.title).toBe('Theirs')
    expect(panelWindow.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
    await nextTick()
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Theirs', revision: 3 })
  })

  it('moves the session pin with a clean correction when no observed base exists', async () => {
    const { ctx, deliver } = await openEditor()
    type Base = { fields: Fields }
    const reader = panelWindow.prksReadWorkMetadataState
    panelWindow.prksReadWorkMetadataState = (() => Promise.reject(new Error('offline'))) as
      unknown as LifecycleWindow['prksReadWorkMetadataState']
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect(ctx.getResource('workMetadataEditor')?.observed).toBeNull()
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    await settle()
    workReads[0]!.resolve({ source: 'server', value: { ...work(), title: 'Theirs', ...theirsAt3 } })
    await settle()
    expect(ctx.ui.workMetaDraft?.title).toBe('Theirs')
    panelWindow.prksReadWorkMetadataState = reader
    serverFields = {}
    panelWindow.prksMountWorkMetadataEditor(ctx, 'work-a', { editing: true })
    await ctx.getResource('workMetadataEditor')?.preparing
    expect((ctx.getResource('workMetadataEditor')?.observed as Base).fields.title)
      .toEqual({ value: 'Theirs', revision: 3 })
  })

  it('pairs a correction only with the revisions read before its own answer', async () => {
    const { ctx, state, deliver } = await openEditor()
    type StateRead = { source: string; value: { work_id: string; fields: Fields } }
    const states: ReturnType<typeof deferred<StateRead>>[] = []
    panelWindow.prksReadWorkMetadataState = (() => {
      const read = deferred<StateRead>()
      states.push(read)
      return read.promise
    }) as unknown as LifecycleWindow['prksReadWorkMetadataState']
    const answer = (title: string, revision: number): StateRead =>
      ({ source: 'server', value: { work_id: 'work-a', fields: { title: { value: title, revision } } } })
    deliver({ acknowledged: ack('title', 'Mine', 2), operation: 'SET_WORK_METADATA_FIELD', op: null })
    deliver({ acknowledged: ack('status', 'Reading', 3), operation: 'SET_WORK_METADATA_FIELD', op: null })
    await settle()
    expect(states.length).toBe(2)
    /* The displaced read's revisions arrive last, and newer. */
    states[1]!.resolve(answer('Theirs', 3))
    await settle()
    states[0]!.resolve(answer('Later', 4))
    await settle()
    workReads.forEach((read) => read.resolve({ source: 'server', value: { ...work(), title: 'Theirs', ...theirsAt3 } }))
    await settle()
    expect(ctx.ui.workMetaDraft?.title).toBe('Theirs')
    expect((state.observed as { fields: Fields }).fields.title).toEqual({ value: 'Theirs', revision: 3 })
  })
})
