import { nextTick } from 'vue'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { prksQueryClient, resetPrksQueryClientForTests } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { dismissRouteSurface, resetRouteSurfaceForTests } from '../../route-surface/lifecycle'
import { mount } from '@vue/test-utils'
import { assessProjectDraftLeave } from './leave'
import ProjectReferencesSection from './ProjectReferencesSection.vue'
import { projectEditing } from './editing'
import type { ProjectIntents } from './intents'
import { changesLinkTargets, projectWrite, refreshProjects } from './records'
import type { ProjectDetail } from '../../api/projects'
import { presentProjectDetail, presentProjectsIndex, registerProjectsBridge } from './session'

afterEach(() => {
  resetRouteSurfaceForTests()
  resetPrksQueryClientForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksReadProjectTitle
  delete window.prksPromptTextDialog
  delete window.prksConfirmDestructive
  delete window.prksAlertDialog
  delete window.prksNavigate
  delete window.prksOfflineGuardMutation
  delete window.prksOpenResearchPicker
  delete window.fetchWorks
  delete window.prksConfirmUnsavedRouteLeave
  delete window.prksSync
  delete window.prksOfflineOnMergeLearned
  delete window.prksOfflineRuntimeState
  delete window.prksOfflineRuntimeSubscribe
})

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(routeName: string) {
  return {
    tabId: 'tab-1',
    isCurrent: (generation: number) => generation === 1,
    lastResolvedRoute: { name: routeName },
  }
}

const NOW = '2026-12-07T00:00:00Z'

function detail(revision = 0, title = 'Late style') {
  return {
    id: 'RP-1',
    title,
    purpose: 'Adorno on Beethoven',
    description: '',
    scope: '',
    state: 'active',
    revision,
    created_at: NOW,
    updated_at: NOW,
    questions: [
      {
        id: 'RQ-1', parent_question_id: null, kind: 'question', statement: 'What is late style?', notes: '',
        state: 'open', resolution: '', order_index: 1, revision: 0, created_at: NOW, updated_at: NOW,
      },
      {
        id: 'RQ-2', parent_question_id: null, kind: 'open_problem', statement: 'No study of the sketches', notes: '',
        state: 'open', resolution: '', order_index: 2, revision: 0, created_at: NOW, updated_at: NOW,
      },
    ],
    links: [
      {
        id: 'RL-1', question_id: 'RQ-2', role: 'contrary', locator: 'p. 12', note: 'Reads the sketches.', revision: 0,
        target: { type: 'work', id: 'W-1', label: 'Beethoven', kind: null, project_id: null, project_title: null },
        created_at: NOW, updated_at: NOW,
      },
    ],
  }
}

type Reply = { status: number; body: unknown }
type Question = ReturnType<typeof detail>['questions'][number]

/** Questions kept as the server keeps them: reads sorted by place, and a reorder of one list with its base check. */
function orderedQuestions(initial: Question[]) {
  let rows = initial.map((q) => ({ ...q }))
  const sorted = () => [...rows].sort((a, b) => a.order_index - b.order_index)
  const listOf = (parent: string | null, kind: string | null) =>
    sorted().filter((q) => q.parent_question_id === parent && (kind === null || q.kind === kind))
  return {
    rows: () => sorted(),
    set(next: Question[]) {
      rows = next.map((q) => ({ ...q }))
    },
    reorder(init: RequestInit): Reply {
      const sent = JSON.parse(String(init.body)) as {
        parent_question_id: string | null; kind: string | null; question_ids: string[]; base_question_ids: string[]
      }
      const list = listOf(sent.parent_question_id, sent.kind)
      const current = list.map((q) => q.id)
      if (JSON.stringify(current) !== JSON.stringify(sent.question_ids)) {
        if (JSON.stringify(current) !== JSON.stringify(sent.base_question_ids)) {
          return { status: 409, body: { error: 'The order of the questions changed in another place.', code: 'order_changed' } }
        }
        const places = list.map((q) => q.order_index)
        rows = rows.map((q) => {
          const at = sent.question_ids.indexOf(q.id)
          return at < 0 ? q : { ...q, order_index: places[at] }
        })
      }
      return { status: 200, body: {} }
    },
  }
}



function fakeServer(routes: Record<string, (init: RequestInit) => Reply>) {
  const requests: { key: string; init: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${new URL(url, location.origin).pathname}`
      requests.push({ key, init })
      const route = routes[key]
      const reply = route ? route(init) : { status: 404, body: { error: 'Not found.' } }
      return new Response(JSON.stringify(reply.body), { status: reply.status })
    }),
  )
  return requests
}

describe('Research Projects session', () => {
  it('lists Projects with their counts and creates one with a keyed request', async () => {
    const requests = fakeServer({
      'GET /api/projects': () => ({
        status: 200,
        body: [{
          id: 'RP-1', title: 'Late style', purpose: '', state: 'paused', revision: 0, question_count: 3,
          open_question_count: 2, open_problem_count: 0, link_count: 1, created_at: NOW, updated_at: NOW,
        }],
      }),
      'POST /api/projects': () => ({ status: 201, body: { ...detail(), id: 'RP-2', title: 'New one' } }),
    })
    window.prksPromptTextDialog = vi.fn(async () => '  New one ')
    window.prksNavigate = vi.fn()
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    const row = el.querySelector('[data-prks-role="project-row"]')
    expect(row?.textContent).toContain('Late style')
    expect(row?.textContent).toContain('Paused')
    expect(row?.textContent).toContain('3 questions')
    expect(row?.textContent).toContain('2 open')
    ;(el.querySelector('#prks-project-new') as HTMLButtonElement).click()
    await flush()
    const create = requests.find((request) => request.key === 'POST /api/projects')
    expect(JSON.parse(String(create?.init.body))).toEqual({ title: 'New one' })
    expect(new Headers(create?.init.headers).get('PRKS-Request-Key')).toBeTruthy()
    expect(window.prksNavigate).toHaveBeenCalledWith('#/projects/RP-2', { tabId: 'tab-1' })
  })

  it('shows the connection-required view while the open index is offline', async () => {
    let served: Reply = { status: 200, body: [] }
    const requests = fakeServer({ 'GET /api/projects': () => served })
    // The classic route refresh waits for a settlement that never comes here.
    window.prksSync = Object.assign({ subscribe: vi.fn(() => () => {}) }, { settled: () => new Promise<void>(() => {}) })
    let state = 'online'
    const listeners: ((next: string) => void)[] = []
    window.prksOfflineRuntimeState = () => state
    window.prksOfflineRuntimeSubscribe = (listener) => {
      listeners.push(listener)
      return () => listeners.splice(listeners.indexOf(listener), 1)
    }
    const el = host()
    const tab = owner('projects')
    presentProjectsIndex({ owner: tab, host: el, generation: 1 })
    await flush()
    expect(el.querySelector('#prks-project-new')).not.toBeNull()

    state = 'offline'
    listeners.forEach((listener) => listener(state))
    await flush()
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(el.querySelector('#prks-project-new')).toBeNull()
    expect(el.querySelector('#prks-project-new-empty')).toBeNull()

    served = { status: 500, body: { error: 'Internal error.' } }
    await refreshProjects()
    await flush()
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects').length
    const before = reads()
    served = {
      status: 200,
      body: [{
        id: 'RP-2', title: 'Kafka and the law', purpose: '', state: 'active', revision: 0, question_count: 0,
        open_question_count: 0, open_problem_count: 0, link_count: 0, created_at: NOW, updated_at: NOW,
      }],
    }
    state = 'online'
    listeners.forEach((listener) => listener(state))
    await flush()
    expect(reads()).toBe(before + 1)
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).toBeNull()
    expect(el.querySelector('[data-prks-projects-refresh-error]')).toBeNull()
    expect(el.querySelector('[data-prks-role="project-row"]')?.textContent).toContain('Kafka and the law')
    dismissRouteSurface(tab)
    expect(listeners).toEqual([])
  })

  it('hides an open Project offline and keeps its drafts guarded until the connection returns', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    let state = 'online'
    const listeners: ((next: string) => void)[] = []
    window.prksOfflineRuntimeState = () => state
    window.prksOfflineRuntimeSubscribe = (listener) => {
      listeners.push(listener)
      return () => listeners.splice(listeners.indexOf(listener), 1)
    }
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const node = () => el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement | null
    ;(node()!.querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    const notes = node()!.querySelector('form textarea') as HTMLTextAreaElement
    notes.value = 'Unsaved.'
    notes.dispatchEvent(new Event('input'))

    state = 'offline'
    listeners.forEach((listener) => listener(state))
    await flush()
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(node()).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })

    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    const before = reads()
    state = 'online'
    listeners.forEach((listener) => listener(state))
    await flush()
    expect(reads()).toBe(before + 1)
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).toBeNull()
    expect((node()!.querySelector('form textarea') as HTMLTextAreaElement).value).toBe('Unsaved.')
    dismissRouteSurface(tab)
    expect(listeners).toEqual([])
  })

  it('closes an overview editor whose save finished while the page was offline', async () => {
    let served = detail(4)
    let answer: () => void = () => {}
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1': () => ({ status: 200, body: served }),
    })
    const realFetch = window.fetch
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit = {}) => (init.method === 'PATCH'
      ? new Promise<Response>((resolve) => {
        answer = () => {
          served = detail(5, 'Later style')
          void realFetch(url, init).then(resolve)
        }
      })
      : realFetch(url, init))))
    let state = 'online'
    const listeners: ((next: string) => void)[] = []
    window.prksOfflineRuntimeState = () => state
    window.prksOfflineRuntimeSubscribe = (listener) => {
      listeners.push(listener)
      return () => listeners.splice(listeners.indexOf(listener), 1)
    }
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = 'Later style'
    title.dispatchEvent(new Event('input'))
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()

    state = 'offline'
    listeners.forEach((listener) => listener(state))
    await flush()
    answer()
    await flush()
    state = 'online'
    listeners.forEach((listener) => listener(state))
    await flush()
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Later style')
  })

  it('does not present a detail request without a Project id', async () => {
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    registerProjectsBridge(window)
    for (const projectId of [undefined, '', '  ']) {
      const el = host()
      expect(window.prksVuePresentRoute?.({ feature: 'project-detail', owner: owner('project-detail'), host: el, projectId, generation: 1 }))
        .toBe(false)
      expect(el.querySelector('[data-prks-project-detail-view]')).toBeNull()
    }
    const el = host()
    expect(window.prksVuePresentRoute?.({ feature: 'project-detail', owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 }))
      .toBe(true)
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Late style')
  })

  it('sends nothing when the offline runtime refuses the write', async () => {
    const requests = fakeServer({ 'GET /api/projects': () => ({ status: 200, body: [] }) })
    window.prksPromptTextDialog = vi.fn(async () => 'Offline idea')
    window.prksOfflineGuardMutation = vi.fn(() => true)
    window.prksAlertDialog = vi.fn(async () => {})
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    expect(el.textContent).toContain('No Research Projects yet.')
    ;(el.querySelector('#prks-project-new') as HTMLButtonElement).click()
    await flush()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
    expect(window.prksAlertDialog).not.toHaveBeenCalled()
  })

  it('paints questions, open problems and their evidence, and reports an edit conflict', async () => {
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }),
      'PATCH /api/projects/RP-1': () => ({
        status: 409,
        body: { error: 'This Project changed in another place.', code: 'revision_conflict' },
      }),
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Late style')
    expect(el.querySelector('[data-prks-project-question="RQ-1"]')?.textContent).toContain('What is late style?')
    const problem = el.querySelector('[data-prks-project-question="RQ-2"]')
    expect(problem?.textContent).toContain('Your claim')
    const contrary = problem?.querySelector('[data-prks-evidence="contrary"]')
    expect(contrary?.textContent).toContain('Beethoven')
    expect(contrary?.textContent).toContain('p. 12')
    expect(contrary?.textContent).toContain('Reads the sketches.')
    expect(contrary?.querySelector('a')?.getAttribute('href')).toBe('#/works/W-1')

    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = 'Later style'
    title.dispatchEvent(new Event('input'))
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()
    expect(el.querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
  })

  it.each([
    ['a refresh before the first Save', true],
    ['the refresh the conflict starts', false],
  ])('saves on the revision the editor opened on, then on the copy %s brought', async (_name, refreshFirst) => {
    let served = detail(4)
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1': (init) => {
        const sent = JSON.parse(String(init.body)) as { base_revision: number; title: string }
        if (sent.base_revision !== served.revision) {
          return { status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }
        }
        served = { ...detail(served.revision + 1, sent.title) }
        return { status: 200, body: served }
      },
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    served = detail(5, 'Saved in another pane')
    if (refreshFirst) {
      await prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
      await flush()
    }
    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = 'Mine'
    title.dispatchEvent(new Event('input'))
    const form = el.querySelector('[data-project-editor=overview]') as HTMLFormElement
    form.dispatchEvent(new Event('submit'))
    await nextTick()
    expect(title.readOnly).toBe(true)
    await flush()
    expect(el.querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
    expect(title.readOnly).toBe(false)
    expect(title.value).toBe('Mine')
    expect(el.querySelector('[data-prks-elsewhere="title"]')?.textContent).toContain('Saved in another pane')
    form.dispatchEvent(new Event('submit'))
    await flush()
    const bases = requests
      .filter((request) => request.key === 'PATCH /api/projects/RP-1')
      .map((request) => (JSON.parse(String(request.init.body)) as { base_revision: number }).base_revision)
    expect(bases).toEqual([4, 5])
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Mine')
  })

  it('shows the value saved in another place when both edited the same field', async () => {
    let served = detail(4)
    const question = () => served.questions[0]
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1/questions/RQ-1': (init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if (body.base_revision !== question().revision) return { status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }
        served = { ...served, questions: [{ ...question(), ...body, revision: question().revision + 1 }, ...served.questions.slice(1)] }
        return { status: 200, body: served }
      },
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const node = () => el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    ;(node().querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    expect(node().querySelector('[data-prks-elsewhere]')).toBeNull()

    served = { ...served, questions: [{ ...question(), notes: 'Theirs.', state: 'deferred', revision: 1 }, ...served.questions.slice(1)] }
    const notes = node().querySelectorAll('form textarea')[0] as HTMLTextAreaElement
    notes.value = 'Mine.'
    notes.dispatchEvent(new Event('input'))
    node().querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()

    expect(node().querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
    expect((node().querySelectorAll('form textarea')[0] as HTMLTextAreaElement).value).toBe('Mine.')
    expect(node().querySelector('[data-prks-elsewhere="notes"]')?.textContent).toContain('Theirs.')
    expect(node().querySelector('[data-prks-elsewhere="state"]')).toBeNull()
    expect((node().querySelector('form select') as HTMLSelectElement).value).toBe('deferred')

    node().querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    const sent = requests.filter((r) => r.key.startsWith('PATCH')).map((r) => JSON.parse(String(r.init.body)) as unknown)
    expect(sent).toEqual([{ base_revision: 0, notes: 'Mine.' }, { base_revision: 1, notes: 'Mine.' }])
    expect(question()).toMatchObject({ notes: 'Mine.', state: 'deferred' })
  })

  it('sends only the fields the researcher changed, and keeps another edit across a conflict', async () => {
    let served = detail(4)
    const patch = (
      find: (body: Record<string, unknown>) => { revision: number },
      apply: (body: Record<string, unknown>) => void,
    ) => (init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if (body.base_revision !== find(body).revision) return { status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }
      apply(body)
      return { status: 200, body: served }
    }
    const question = () => served.questions[0]
    const link = () => served.links[0]
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1/questions/RQ-1': patch(question, (body) => {
        served = { ...served, questions: [{ ...question(), ...body, revision: question().revision + 1 }, ...served.questions.slice(1)] }
      }),
      'PATCH /api/projects/RP-1/links/RL-1': patch(link, (body) => {
        served = { ...served, links: [{ ...link(), ...body, revision: link().revision + 1 }] }
      }),
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const node = () => el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    const linkItem = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;(node().querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    ;([...linkItem().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()

    served = {
      ...served,
      questions: [{ ...question(), notes: 'Theirs.', revision: 1 }, ...served.questions.slice(1)],
      links: [{ ...link(), locator: 'p. 40', revision: 1 }],
    }
    const statement = node().querySelector('form input[type="text"]') as HTMLInputElement
    statement.value = 'What is lateness?'
    statement.dispatchEvent(new Event('input'))
    const note = linkItem().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My reading.'
    note.dispatchEvent(new Event('input'))
    for (const form of [node().querySelector('form'), linkItem().querySelector('form')] as HTMLFormElement[]) {
      form.dispatchEvent(new Event('submit'))
      await flush()
    }
    expect(node().querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
    expect((linkItem().querySelector('form input[type="text"]') as HTMLInputElement).value).toBe('p. 40')
    for (const form of [node().querySelector('form'), linkItem().querySelector('form')] as HTMLFormElement[]) {
      form.dispatchEvent(new Event('submit'))
      await flush()
    }

    const sent = requests
      .filter((request) => request.key.startsWith('PATCH'))
      .map((request) => JSON.parse(String(request.init.body)) as Record<string, unknown>)
    expect(sent).toEqual([
      { base_revision: 0, statement: 'What is lateness?' },
      { base_revision: 0, note: 'My reading.' },
      { base_revision: 1, statement: 'What is lateness?' },
      { base_revision: 1, note: 'My reading.' },
    ])
    expect(question()).toMatchObject({ statement: 'What is lateness?', notes: 'Theirs.', revision: 2 })
    expect(link()).toMatchObject({ note: 'My reading.', locator: 'p. 40', revision: 2 })
  })

  it('shows the note saved in another place on a link both edited', async () => {
    let served = detail(4)
    const link = () => served.links[0]
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1/links/RL-1': () => ({ status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }),
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const item = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;([...item().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    served = { ...served, links: [{ ...link(), note: 'Their reading.', revision: 1 }] }
    const note = item().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My reading.'
    note.dispatchEvent(new Event('input'))
    item().querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()

    expect((item().querySelector('textarea') as HTMLTextAreaElement).value).toBe('My reading.')
    const shown = item().querySelector('[data-prks-elsewhere="note"]') as HTMLElement
    expect(shown.textContent).toContain('Their reading.')
    const described = item().querySelector('textarea')!.getAttribute('aria-describedby')!.split(' ')
    expect(described).toContain(shown.id)
    expect(described.length).toBe(2)
  })

  it('clears a question\'s and a link\'s save status when Cancel closes the editor', async () => {
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }),
      'PATCH /api/projects/RP-1/questions/RQ-1': () => ({ status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }),
      'PATCH /api/projects/RP-1/links/RL-1': () => ({ status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }),
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const node = el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    const link = el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    const cancel = (within: HTMLElement) => [...within.querySelectorAll('form button')]
      .find((b) => b.textContent?.trim() === 'Cancel') as HTMLButtonElement

    ;(node.querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    const notes = node.querySelector('form textarea') as HTMLTextAreaElement
    notes.value = 'Mine.'
    notes.dispatchEvent(new Event('input'))
    node.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(node.querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
    cancel(node).click()
    await flush()
    expect(node.querySelector('[data-prks-edit-status]')).toBeNull()

    ;([...link.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const note = link.querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My reading.'
    note.dispatchEvent(new Event('input'))
    link.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(link.querySelector('[data-prks-edit-status="conflict"]')).not.toBeNull()
    cancel(link).click()
    await flush()
    expect(link.querySelector('[data-prks-edit-status]')).toBeNull()
  })

  it('saves on the refreshed revision after a conflict moves the link to another role', async () => {
    let served = detail(4)
    const link = () => served.links[0]
    let patches = 0
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'PATCH /api/projects/RP-1/links/RL-1': () =>
        ++patches === 1
          ? { status: 409, body: { error: 'Changed.', code: 'revision_conflict' } }
          : { status: 200, body: served },
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const item = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    const group = () => item().closest('[data-prks-evidence]')?.getAttribute('data-prks-evidence')
    expect(group()).toBe('contrary')
    ;([...item().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    served = { ...served, links: [{ ...link(), role: 'supports', revision: 1 }] }
    const note = item().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My reading.'
    note.dispatchEvent(new Event('input'))
    item().querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(group()).toBe('supports')
    expect((item().querySelector('textarea') as HTMLTextAreaElement).value).toBe('My reading.')
    item().querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()

    const sent = requests.filter((r) => r.key === 'PATCH /api/projects/RP-1/links/RL-1').map((r) => JSON.parse(String(r.init.body)))
    expect(sent.map((body) => body.base_revision)).toEqual([0, 1])
    expect(sent[1].note).toBe('My reading.')
  })

  it('names a linked Person who has no name', async () => {
    const base = detail(4)
    const served = {
      ...base,
      links: [{
        ...base.links[0], question_id: null, role: 'related', locator: '',
        target: { type: 'person', id: 'P-1', label: '', kind: null, project_id: null, project_title: null },
      }],
    }
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    expect(el.querySelector('[data-prks-project-link="RL-1"] .prks-project-link__title')?.textContent).toBe('Unnamed person')
  })

  it('tells why a title or question of spaces only is not saved', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = '   '
    title.dispatchEvent(new Event('input'))
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()
    expect(title.closest('.prks-field')?.querySelector('.prks-field__error')?.textContent).toContain('Spaces only')
    expect(document.activeElement).toBe(title)
    title.value = 'Later'
    title.dispatchEvent(new Event('input'))
    await flush()
    expect(title.closest('.prks-field')?.querySelector('.prks-field__error')).toBeNull()

    const question = el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    ;([...question.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const statement = question.querySelector('input.prks-input') as HTMLInputElement
    statement.value = ' '
    statement.dispatchEvent(new Event('input'))
    question.querySelector('form')!.dispatchEvent(new Event('submit'))
    await flush()
    expect(statement.closest('.prks-field')?.querySelector('.prks-field__error')?.textContent).toContain('Spaces only')
    expect(requests.filter((r) => r.key.startsWith('PATCH'))).toEqual([])
  })

  it('invalidates Projects only after their reads are cancelled', async () => {
    const client = prksQueryClient()
    let cancelled!: () => void
    const cancel = vi.spyOn(client, 'cancelQueries').mockImplementation(
      () => new Promise<void>((resolve) => (cancelled = resolve)),
    )
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    onTestFinished(() => {
      cancel.mockRestore()
      invalidate.mockRestore()
    })
    const refreshed = refreshProjects(client)
    await flush()
    expect(cancel).toHaveBeenCalledWith({ queryKey: prksQueryKeys.projects.all() })
    expect(invalidate).not.toHaveBeenCalled()
    cancelled()
    await refreshed
    expect(invalidate).toHaveBeenCalledWith({ queryKey: prksQueryKeys.projects.all() })
  })

  it('does not let a title read sent before a write paint the old copy', async () => {
    let served = detail(4)
    const held: (() => void)[] = []
    let hold = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      const body = served
      if (hold) {
        await new Promise<void>((resolve) => held.push(resolve))
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      }
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    registerProjectsBridge(window)
    const title = window.prksReadProjectTitle?.('RP-1')
    await flush()

    hold = false
    await projectWrite(async () => {
      served = detail(5, 'Renamed')
    })
    held.shift()!()
    await expect(title).resolves.toBe('Renamed')
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Renamed')
  })

  it('refuses another move until a refresh paints the last one', async () => {
    const third = {
      id: 'RQ-3', parent_question_id: null, kind: 'question', statement: 'Who heard it late?', notes: '',
      state: 'open', resolution: '', order_index: 3, revision: 0, created_at: NOW, updated_at: NOW,
    }
    const base = detail(1)
    const questions = orderedQuestions([...base.questions, third])
    let readFails = false
    let answerLost = false
    const requests = fakeServer({
      'GET /api/projects/RP-1': () =>
        readFails ? { status: 500, body: { error: 'Down.' } } : { status: 200, body: { ...base, questions: questions.rows() } },
      'PUT /api/projects/RP-1/questions/order': (init) => {
        const answer = questions.reorder(init)
        readFails = true
        return answerLost ? { status: 500, body: { error: 'Lost.' } } : { ...answer, body: { ...base, questions: questions.rows() } }
      },
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const moveDown = () =>
      (el.querySelector('[data-prks-project-question="RQ-1"] [aria-label="Move down"]') as HTMLButtonElement).click()
    const moves = () => requests.filter((request) => request.key === 'PUT /api/projects/RP-1/questions/order').length

    moveDown()
    await flush()
    expect(moves()).toBe(1)
    expect(el.querySelector('[data-prks-project-refresh-error]')).not.toBeNull()
    moveDown()
    await flush()
    expect(moves()).toBe(1)

    readFails = false
    ;(el.querySelector('[data-prks-role="project-refresh-retry"]') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-project-refresh-error]')).toBeNull()
    ;(el.querySelector('[data-prks-project-question="RQ-1"] [aria-label="Move up"]') as HTMLButtonElement).click()
    await flush()
    expect(moves()).toBe(2)

    readFails = false
    await prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
    await flush()
    answerLost = true
    moveDown()
    await flush()
    expect(moves()).toBe(3)
    moveDown()
    await flush()
    expect(moves()).toBe(3)
  })

  it('does not count a read that started before a move as the read after it', async () => {
    const third = {
      id: 'RQ-3', parent_question_id: null, kind: 'question', statement: 'Who heard it late?', notes: '',
      state: 'open', resolution: '', order_index: 3, revision: 0, created_at: NOW, updated_at: NOW,
    }
    const base = detail(1)
    const served = { ...base, questions: [...base.questions, third] }
    let releaseSlowRead: (() => void) | null = null
    let reads: 'ok' | 'slow' | 'fail' = 'ok'
    let moves = 0
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const key = `${init.method ?? 'GET'} ${new URL(url, location.origin).pathname}`
        if (key === 'GET /api/projects/RP-1') {
          if (reads === 'fail') return reply(500, { error: 'Down.' })
          if (reads === 'slow') await new Promise<void>((resolve) => { releaseSlowRead = resolve })
          return reply(200, served)
        }
        if (key === 'PUT /api/projects/RP-1/questions/order') {
          moves += 1
          releaseSlowRead?.()
          await flush()
          reads = 'fail'
          return reply(500, { error: 'Lost.' })
        }
        return reply(404, { error: 'Not found.' })
      }),
    )
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    reads = 'slow'
    void prksQueryClient().refetchQueries({ queryKey: prksQueryKeys.projects.all() })
    await flush()
    const moveDown = () =>
      (el.querySelector('[data-prks-project-question="RQ-1"] [aria-label="Move down"]') as HTMLButtonElement).click()

    moveDown()
    for (let i = 0; i < 3; i += 1) await flush()
    expect(moves).toBe(1)
    expect(el.querySelector('[data-prks-project-refresh-error]')).not.toBeNull()
    moveDown()
    await flush()
    expect(moves).toBe(1)
  })

  it('keeps the move hold when a read sent before the move answers after it settles', async () => {
    const third = {
      id: 'RQ-3', parent_question_id: null, kind: 'question', statement: 'Who heard it late?', notes: '',
      state: 'open', resolution: '', order_index: 3, revision: 0, created_at: NOW, updated_at: NOW,
    }
    const base = detail(1)
    const served = { ...base, questions: [...base.questions, third] }
    const slowReads: (() => void)[] = []
    let reads: 'ok' | 'slow' | 'fail' = 'ok'
    let moves = 0
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const key = `${init.method ?? 'GET'} ${new URL(url, location.origin).pathname}`
        if (key === 'GET /api/projects/RP-1') {
          if (reads === 'fail') return reply(500, { error: 'Down.' })
          if (reads === 'slow') await new Promise<void>((resolve) => { slowReads.push(resolve) })
          return reply(200, served)
        }
        if (key === 'PUT /api/projects/RP-1/questions/order') {
          moves += 1
          reads = 'fail'
          return reply(500, { error: 'Lost.' })
        }
        return reply(404, { error: 'Not found.' })
      }),
    )
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    reads = 'slow'
    void prksQueryClient().refetchQueries({ queryKey: prksQueryKeys.projects.all() })
    await flush()
    const moveDown = () =>
      (el.querySelector('[data-prks-project-question="RQ-1"] [aria-label="Move down"]') as HTMLButtonElement).click()

    // The slow read lands after the move settles and before the write's refresh can cancel it.
    const client = prksQueryClient()
    const cancel = client.cancelQueries.bind(client)
    let landed = false
    const spy = vi.spyOn(client, 'cancelQueries').mockImplementationOnce(async (...args) => {
      slowReads[0]()
      for (let i = 0; i < 3; i += 1) await flush()
      landed = client.getQueryState(prksQueryKeys.projects.detail('RP-1'))?.fetchStatus === 'idle'
      return cancel(...args)
    })
    onTestFinished(() => spy.mockRestore())

    moveDown()
    for (let i = 0; i < 6; i += 1) await flush()
    expect(moves).toBe(1)
    expect(landed).toBe(true)
    expect(el.querySelector('[data-prks-project-refresh-error]')).not.toBeNull()
    moveDown()
    await flush()
    expect(moves).toBe(1)

    reads = 'ok'
    await prksQueryClient().refetchQueries({ queryKey: prksQueryKeys.projects.all() })
    await flush()
    moveDown()
    await flush()
    expect(moves).toBe(2)
  })

  it('does not count a read sent before a move that lands after the move settles', async () => {
    const base = detail(1)
    let moves = 0
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 500, body: { error: 'Down.' } }),
      'PUT /api/projects/RP-1/questions/order': () => {
        moves += 1
        return { status: 500, body: { error: 'Lost.' } }
      },
    })
    let started = 4
    let landed = 4
    const editing = projectEditing(() => base as ProjectDetail, { started: () => started, landed: () => landed }, {} as ProjectIntents)
    await editing.moveQuestion(['RQ-1', 'RQ-2'], 'RQ-1', 1)
    expect(moves).toBe(1)

    landed = 4
    await expect(editing.moveQuestion(['RQ-1', 'RQ-2'], 'RQ-1', 1)).resolves.toMatchObject({ kind: 'error' })
    expect(moves).toBe(1)
    started = 5
    landed = 5
    await editing.moveQuestion(['RQ-1', 'RQ-2'], 'RQ-1', 1)
    expect(moves).toBe(2)
  })

  it('sends no question delete once a read during the confirm found the Project gone', async () => {
    const requests = fakeServer({})
    let project: ProjectDetail | null = detail(4) as ProjectDetail
    const intents = { confirm: async () => { project = null; return true } } as unknown as ProjectIntents
    const editing = projectEditing(() => project as ProjectDetail, { started: () => 0, landed: () => 0 }, intents)
    await expect(editing.deleteQuestion((detail(4) as ProjectDetail).questions[0])).resolves.toBeNull()
    expect(requests).toHaveLength(0)
  })

  it('sends the list it showed, so a move from a stale list is refused', async () => {
    const extra = (id: string, order: number) => ({
      id, parent_question_id: null, kind: 'question', statement: `Question ${id}`, notes: '',
      state: 'open', resolution: '', order_index: order, revision: 0, created_at: NOW, updated_at: NOW,
    })
    const base = detail(1)
    const questions = orderedQuestions([...base.questions, extra('RQ-3', 3), extra('RQ-4', 4)])
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: { ...base, questions: questions.rows() } }),
      'PUT /api/projects/RP-1/questions/order': (init) => {
        const answer = questions.reorder(init)
        return { ...answer, body: answer.status === 200 ? { ...base, questions: questions.rows() } : answer.body }
      },
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const painted = () =>
      [...el.querySelectorAll('[data-prks-project-question]')]
        .map((node) => node.getAttribute('data-prks-project-question'))
        .filter((id) => id !== 'RQ-2')
    const move = async (id: string, label: 'Move up' | 'Move down') => {
      ;(el.querySelector(`[data-prks-project-question="${id}"] [aria-label="${label}"]`) as HTMLButtonElement).click()
      for (let i = 0; i < 3; i += 1) await flush()
    }
    const sent = () =>
      requests
        .filter((request) => request.key === 'PUT /api/projects/RP-1/questions/order')
        .map((request) => JSON.parse(String(request.init.body)) as Record<string, unknown>)

    await move('RQ-1', 'Move down')
    expect(sent()[0]).toEqual({
      parent_question_id: null, kind: 'question', question_ids: ['RQ-3', 'RQ-1', 'RQ-4'],
      base_question_ids: ['RQ-1', 'RQ-3', 'RQ-4'],
    })
    expect(painted()).toEqual(['RQ-3', 'RQ-1', 'RQ-4'])
    await move('RQ-1', 'Move down')
    expect(sent()[1]).toMatchObject({ question_ids: ['RQ-3', 'RQ-4', 'RQ-1'], base_question_ids: ['RQ-3', 'RQ-1', 'RQ-4'] })
    expect(painted()).toEqual(['RQ-3', 'RQ-4', 'RQ-1'])

    questions.set(questions.rows().map((q) => (q.id === 'RQ-1' ? { ...q, order_index: 0 } : q)))
    await move('RQ-3', 'Move down')
    expect(sent()).toHaveLength(3)
    const question = el.querySelector('[data-prks-project-question="RQ-3"]') as HTMLElement
    expect(question.textContent).toContain('The order of the questions changed in another place.')
    expect(painted()).toEqual(['RQ-1', 'RQ-3', 'RQ-4'])
  })

  it.each([
    ['a new', []],
    ['an existing', ['RL-2']],
  ])('keeps an open link draft when a refresh moves the link into %s role group', async (_group, others) => {
    const base = detail(1)
    const supporting = others.map((id) => ({
      ...base.links[0], id, role: 'supports', locator: '', note: '',
      target: { ...base.links[0].target, id: `W-${id}`, label: `Support ${id}` },
    }))
    let served = { ...base, links: [...supporting, ...base.links] }
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const link = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;([...link().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const note = link().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My unsaved reading.'
    note.dispatchEvent(new Event('input'))

    served = { ...served, links: served.links.map((l) => ({ ...l, role: 'supports' })) }
    await prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
    await flush()

    expect(link().closest('[data-prks-evidence]')?.getAttribute('data-prks-evidence')).toBe('supports')
    expect(link().closest('[data-prks-evidence]')?.querySelectorAll('[data-prks-project-link]')).toHaveLength(others.length + 1)
    expect((link().querySelector('textarea') as HTMLTextAreaElement).value).toBe('My unsaved reading.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
  })

  it('does not add a question once the owner left the Project during the prompt', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(1) }) })
    let answer: (statement: string) => void = () => {}
    window.prksPromptTextDialog = vi.fn(() => new Promise<string>((resolve) => { answer = resolve }))
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('[data-prks-project-question="RQ-1"] [data-prks-role="project-question-add-sub"]') as HTMLButtonElement).click()
    await flush()

    tab.lastResolvedRoute = { name: 'projects' }
    answer('Too late')
    await flush()

    expect(requests.some((r) => r.key.startsWith('POST'))).toBe(false)
  })

  it('gives each pane its own editor control ids', async () => {
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    const panes = [host(), host()]
    panes.forEach((el, index) => {
      presentProjectDetail({ owner: { ...owner('project-detail'), tabId: `tab-${index}` }, host: el, projectId: 'RP-1', generation: 1 })
    })
    await flush()
    for (const el of panes) {
      ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
      ;(el.querySelector('[data-prks-project-question="RQ-1"] [data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    }
    await flush()
    for (const el of panes) {
      const labels = el.querySelectorAll<HTMLLabelElement>('form label[for]')
      expect(labels.length).toBeGreaterThan(5)
      for (const label of labels) {
        expect(document.querySelectorAll(`[id="${label.htmlFor}"]`)).toHaveLength(1)
        expect(el.contains(document.getElementById(label.htmlFor))).toBe(true)
      }
    }
  })

  it('asks before leaving a dirty Project editor and forgets it once closed', async () => {
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    const confirm = vi.fn(async () => false)
    window.prksConfirmUnsavedRouteLeave = confirm
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()

    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = 'Unsaved'
    title.dispatchEvent(new Event('input'))
    const question = el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    ;(question.querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
    confirm.mockResolvedValueOnce(true)
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()

    dismissRouteSurface(tab)
    await flush()
    confirm.mockClear()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('lets the page leave a deleted Project without asking about its open draft', async () => {
    let served: Reply = { status: 200, body: detail(4) }
    fakeServer({
      'GET /api/projects/RP-1': () => served,
      'DELETE /api/projects/RP-1': () => {
        served = { status: 500, body: { error: 'Internal error.' } }
        return { status: 200, body: { status: 'deleted' } }
      },
    })
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    window.prksNavigate = vi.fn()
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const title = el.querySelector('[data-project-editor=overview] [data-field=title]') as HTMLInputElement
    title.value = 'Unsaved'
    title.dispatchEvent(new Event('input'))
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })

    ;(el.querySelector('#prks-project-delete') as HTMLButtonElement).click()
    await flush()

    expect(window.prksNavigate).toHaveBeenCalledWith('#/projects', { tabId: 'tab-1', replace: true })
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()
    expect(window.prksConfirmUnsavedRouteLeave).toHaveBeenCalledTimes(1)
  })

  it('reads the Project again once a linked record\'s deletion is acknowledged', async () => {
    let served = detail(4)
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    let hear: (event?: unknown) => void = () => {}
    window.prksSync = { subscribe: vi.fn((listener) => { hear = listener; return () => {} }) }
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).not.toBeNull()
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    const before = reads()
    hear({ held: null })
    hear({ refused: { operation: 'DELETE_WORK' } })
    hear({ operation: 'DELETE_TAG', acknowledged: { server_revision: 2 } })
    await flush()
    expect(reads()).toBe(before)
    served = { ...detail(4), links: [] }
    hear({ acknowledged: { server_revision: 3 }, operation: 'DELETE_WORK', op: {} })
    await flush()
    expect(reads()).toBe(before + 1)
    hear({ relayed: { acknowledged: { server_revision: 4 }, operation: 'DELETE_PERSON', op: {} } })
    await flush()
    expect(reads()).toBe(before + 2)
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
  })

  it('reads the Project again once a rename of a linked record is acknowledged', async () => {
    let served = detail(4)
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    let hear: (event?: unknown) => void = () => {}
    window.prksSync = { subscribe: vi.fn((listener) => { hear = listener; return () => {} }) }
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    const before = reads()
    const field = (operation: string, name: string) => ({
      acknowledged: { server_revision: 5 }, operation, op: { operation, payload: { field: name, value: 'x' } },
    })
    hear(field('SET_WORK_METADATA_FIELD', 'publisher'))
    hear(field('SET_PERSON_METADATA_FIELD', 'birth_year'))
    await flush()
    expect(reads()).toBe(before)

    served = { ...served, links: served.links.map((l) => ({ ...l, target: { ...l.target, label: 'Beethoven, Op. 111' } })) }
    hear({ relayed: field('SET_WORK_METADATA_FIELD', 'title') })
    await flush()
    expect(reads()).toBe(before + 1)
    expect(el.querySelector('[data-prks-project-link="RL-1"]')?.textContent).toContain('Beethoven, Op. 111')
  })

  it('reads the Project again after another tab merges a record and keeps the stranded link draft', async () => {
    let served = detail(4)
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    let merged: () => void = () => {}
    window.prksOfflineOnMergeLearned = vi.fn((listener: () => void) => { merged = listener })
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    expect(window.prksOfflineOnMergeLearned).toHaveBeenCalledTimes(1)
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    const before = reads()
    const link = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;([...link().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const note = link().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'My unsaved reading.'
    note.dispatchEvent(new Event('input'))

    served = { ...detail(4), links: [] }
    merged()
    await flush()

    expect(reads()).toBe(before + 1)
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
    const stranded = el.querySelector('[data-prks-stranded-draft="link:RL-1"]') as HTMLElement
    expect(stranded.textContent).toContain('Link to Beethoven')
    expect(stranded.textContent).toContain('My unsaved reading.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })

    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    ;(stranded.querySelector('[data-prks-role="project-stranded-copy"]') as HTMLButtonElement).click()
    await flush()
    expect(writeText).toHaveBeenCalledWith('Locator:\np. 12\n\nYour note:\nMy unsaved reading.')

    window.prksConfirmDestructive = vi.fn(async () => true)
    ;(stranded.querySelector('[data-prks-role="project-stranded-discard"]') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-project-stranded]')).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()
  })

  it('keeps a question draft when another place deletes the question', async () => {
    let served = detail(4)
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('[data-prks-project-question="RQ-1"] [data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    const notes = el.querySelector('[data-prks-project-question="RQ-1"] textarea') as HTMLTextAreaElement
    notes.value = 'Said of Op. 111.'
    notes.dispatchEvent(new Event('input'))

    served = { ...detail(5), questions: detail(5).questions.filter((q) => q.id !== 'RQ-1') }
    await refreshProjects()
    await flush()

    const stranded = el.querySelector('[data-prks-stranded-draft="question:RQ-1"]') as HTMLElement
    expect(stranded.textContent).toContain('This question was deleted in another place.')
    expect(stranded.textContent).toContain('Said of Op. 111.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })

    window.prksConfirmDestructive = vi.fn(async () => false)
    ;(stranded.querySelector('[data-prks-role="project-stranded-discard"]') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-stranded-draft="question:RQ-1"]')).not.toBeNull()
  })

  it('keeps an overview draft when another pane deletes the Project', async () => {
    let served: Reply = { status: 200, body: detail(4) }
    fakeServer({ 'GET /api/projects/RP-1': () => served })
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const purpose = el.querySelector('[data-project-editor=overview] textarea') as HTMLTextAreaElement
    purpose.value = 'Adorno on late Beethoven and Schoenberg'
    purpose.dispatchEvent(new Event('input'))

    served = { status: 404, body: { error: 'Not found.' } }
    await refreshProjects()
    await flush()

    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    const stranded = el.querySelector('[data-prks-stranded-draft="project:RP-1"]') as HTMLElement
    expect(stranded.textContent).toContain('Overview of Late style')
    expect(stranded.textContent).toContain('This Research Project was deleted in another place.')
    expect(stranded.textContent).toContain('Adorno on late Beethoven and Schoenberg')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
  })

  it('does not keep drafts under a question this page deleted', async () => {
    let served = detail(4)
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'DELETE /api/projects/RP-1/questions/RQ-2': () => {
        served = { ...detail(5), questions: detail(5).questions.filter((q) => q.id !== 'RQ-2'), links: [] }
        return { status: 200, body: served }
      },
    })
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const link = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;([...link().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const note = link().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'Under the deleted problem.'
    note.dispatchEvent(new Event('input'))

    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-question-delete"]') as HTMLButtonElement).click()
    await flush()

    expect(el.querySelector('[data-prks-project-question="RQ-2"]')).toBeNull()
    expect(el.querySelector('[data-prks-project-stranded]')).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()
  })

  it('keeps guarding editors that a failed refresh still shows after this page deleted their question', async () => {
    let served: Reply = { status: 200, body: detail(4) }
    fakeServer({
      'GET /api/projects/RP-1': () => served,
      'DELETE /api/projects/RP-1/questions/RQ-2': () => {
        const after = { ...detail(5), questions: detail(5).questions.filter((q) => q.id !== 'RQ-2'), links: [] }
        served = { status: 500, body: { error: 'Internal error.' } }
        return { status: 200, body: after }
      },
    })
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const link = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    const edit = () => ([...link().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    const type = (text: string) => {
      const note = link().querySelector('textarea') as HTMLTextAreaElement
      note.value = text
      note.dispatchEvent(new Event('input'))
    }
    edit()
    await flush()
    type('Confirmed lost.')

    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-question-delete"]') as HTMLButtonElement).click()
    await flush()

    expect(el.querySelector('[data-prks-project-refresh-error]')).not.toBeNull()
    expect(link().querySelector('textarea')).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()

    edit()
    await flush()
    type('Typed after the delete.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })

    served = { status: 200, body: { ...detail(5), questions: detail(5).questions.filter((q) => q.id !== 'RQ-2'), links: [] } }
    ;(el.querySelector('[data-prks-role="project-refresh-retry"]') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-stranded-draft="link:RL-1"]')?.textContent).toContain('Typed after the delete.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
  })

  it('keeps the draft of a subquestion that another place moved out before this page deleted its parent', async () => {
    const base = detail(4)
    const child = { ...base.questions[0], id: 'RQ-3', parent_question_id: 'RQ-2', statement: 'Which sketches?', order_index: 3 }
    let served = { ...base, questions: [...base.questions, child] }
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'DELETE /api/projects/RP-1/questions/RQ-2': () => {
        served = { ...detail(6), questions: [base.questions[0], { ...child, parent_question_id: null }], links: [] }
        return { status: 200, body: served }
      },
    })
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const node = () => el.querySelector('[data-prks-project-question="RQ-3"]') as HTMLElement
    ;(node().querySelector('[data-prks-role="project-question-edit"]') as HTMLButtonElement).click()
    await flush()
    const notes = node().querySelector('textarea') as HTMLTextAreaElement
    notes.value = 'Moved before the delete.'
    notes.dispatchEvent(new Event('input'))

    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-question-delete"]') as HTMLButtonElement).click()
    await flush()

    expect(el.querySelector('[data-prks-project-question="RQ-2"]')).toBeNull()
    expect((node().querySelector('textarea') as HTMLTextAreaElement).value).toBe('Moved before the delete.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
  })

  it('does not keep the draft of a link this editor removed', async () => {
    let served = detail(4)
    fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'DELETE /api/projects/RP-1/links/RL-1': () => {
        served = { ...detail(5), links: [] }
        return { status: 200, body: served }
      },
    })
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const link = () => el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;([...link().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement).click()
    await flush()
    const note = link().querySelector('textarea') as HTMLTextAreaElement
    note.value = 'Not wanted.'
    note.dispatchEvent(new Event('input'))

    ;(link().querySelector('[data-prks-role="project-link-remove"]') as HTMLButtonElement).click()
    await flush()

    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
    expect(el.querySelector('[data-prks-project-stranded]')).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.toBeNull()
  })

  it('hears a merge in another tab while the route reads the Project title', async () => {
    let served = detail(4)
    const held: (() => void)[] = []
    let hold = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      const body = served
      if (hold) {
        await new Promise<void>((resolve) => held.push(resolve))
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      }
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    let merged: () => void = () => {}
    window.prksOfflineOnMergeLearned = vi.fn((listener: () => void) => { merged = listener })
    registerProjectsBridge(window)
    const title = window.prksReadProjectTitle?.('RP-1')
    await flush()

    hold = false
    served = { ...detail(4), links: [] }
    merged()
    await flush()
    held.shift()!()
    await expect(title).resolves.toBe('Late style')
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    expect(el.querySelector('[data-prks-project-question="RQ-1"]')).not.toBeNull()
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
  })

  it('hears a linked record\'s deletion while the route reads the Project title', async () => {
    let served = detail(4)
    const held: (() => void)[] = []
    let hold = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      const body = served
      if (hold) {
        await new Promise<void>((resolve) => held.push(resolve))
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      }
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    let hear: (event?: unknown) => void = () => {}
    window.prksSync = { subscribe: vi.fn((listener) => { hear = listener; return () => {} }) }
    registerProjectsBridge(window)
    const title = window.prksReadProjectTitle?.('RP-1')
    await flush()

    hold = false
    served = { ...detail(4), links: [] }
    hear({ acknowledged: { server_revision: 3 }, operation: 'DELETE_WORK', op: {} })
    await flush()
    held.shift()!()
    await expect(title).resolves.toBe('Late style')
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    expect(el.querySelector('[data-prks-project-question="RQ-1"]')).not.toBeNull()
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
  })

  it('does not let a title read sent before a merge paint the old links', async () => {
    let served = detail(4)
    const held: (() => void)[] = []
    let hold = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      const body = served
      if (hold) {
        await new Promise<void>((resolve) => held.push(resolve))
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      }
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    registerProjectsBridge(window)
    const title = window.prksReadProjectTitle?.('RP-1')
    await flush()
    expect(held).toHaveLength(1)

    hold = false
    served = { ...detail(4), links: [] }
    await refreshProjects()
    held.shift()!()
    await expect(title).resolves.toBe('Late style')
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    expect(el.querySelector('[data-prks-project-question="RQ-1"]')).not.toBeNull()
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
  })

  it.each([
    ['SET_PERSON_METADATA_FIELD', 'last_name'],
    ['SET_POSITION_FIELD', 'name'],
    ['SET_ARGUMENT_FIELD', 'kind'],
    ['SET_CONCEPT_IDENTITY', undefined],
    ['MERGE_WORKS', undefined],
  ])('counts %s %s as a change to link targets', (operation, name) => {
    const op = { operation, payload: name ? { field: name } : {} }
    expect(changesLinkTargets({ acknowledged: {}, operation, op })).toBe(true)
    expect(changesLinkTargets({ refused: op })).toBe(false)
  })

  it('keeps a title wait alive when another pane cancels the shared read', async () => {
    const answers: ((value: Response) => void)[] = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve) })))
    registerProjectsBridge(window)
    const title = window.prksReadProjectTitle?.('RP-1', new AbortController().signal)
    await flush()
    await prksQueryClient().cancelQueries({ queryKey: prksQueryKeys.projects.detail('RP-1') })
    await flush()
    expect(answers).toHaveLength(2)
    answers[1](new Response(JSON.stringify(detail(0, 'Kept')), { status: 200 }))
    await expect(title).resolves.toBe('Kept')
  })

  it('ends one pane\'s title wait without ending the shared read', async () => {
    const reads: { signal: AbortSignal | null | undefined; answer: (value: Response) => void }[] = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
      reads.push({ signal: init?.signal, answer: resolve })
    })))
    registerProjectsBridge(window)
    const leaving = new AbortController()
    const first = window.prksReadProjectTitle?.('RP-1', leaving.signal)
    const second = window.prksReadProjectTitle?.('RP-1', new AbortController().signal)
    await flush()
    expect(reads).toHaveLength(1)
    const [shared] = reads
    leaving.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await flush()
    expect(shared.signal?.aborted).toBe(false)
    expect(reads).toHaveLength(1)
    shared.answer(new Response(JSON.stringify(detail(0, 'Shared')), { status: 200 }))
    await expect(second).resolves.toBe('Shared')
  })

  it('shows not found for a missing Project and publishes the title read', async () => {
    fakeServer({ 'GET /api/projects/RP-9': () => ({ status: 404, body: { error: 'Research Project not found.' } }) })
    registerProjectsBridge(window)
    await expect(window.prksReadProjectTitle?.('RP-9')).resolves.toBeNull()
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-9', generation: 1 })
    await flush()
    expect(el.textContent).toContain('Research Project not found.')
  })

  it('links a picked record as supporting evidence and shows the answer', async () => {
    let added: unknown = null
    let served = detail()
    const requests = fakeServer({
      'GET /api/projects/RP-1': () => ({ status: 200, body: served }),
      'POST /api/projects/RP-1/links': (init) => {
        added = JSON.parse(String(init.body))
        const next = detail()
        served = next
        next.links.push({
          id: 'RL-2', question_id: 'RQ-2', role: 'supports', locator: '', note: '', revision: 0,
          target: { type: 'work', id: 'W-2', label: 'Doktor Faustus', kind: null, project_id: null, project_title: null },
          created_at: NOW, updated_at: NOW,
        })
        return { status: 201, body: next }
      },
    })
    window.fetchWorks = vi.fn(async () => [{ id: 'W-2', title: 'Doktor Faustus' }])
    window.prksOpenResearchPicker = vi.fn<NonNullable<Window['prksOpenResearchPicker']>>((opts) => {
      expect(opts.items().some((item) => item.id === 'RQ-2')).toBe(false)
      opts.onPick('W-2', 'work')
    })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-add-supporting"]') as HTMLButtonElement).click()
    await flush()
    expect(added).toEqual({ target: { type: 'work', id: 'W-2' }, question_id: 'RQ-2', role: 'supports' })
    expect(el.querySelector('[data-prks-evidence="supports"]')?.textContent).toContain('Doktor Faustus')
    expect(requests.filter((request) => request.key === 'POST /api/projects/RP-1/links')).toHaveLength(1)
  })

  it('sends nothing when the picker closes without a pick', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    window.prksOpenResearchPicker = vi.fn((opts) => opts.onClose?.())
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const button = el.querySelector('#prks-project-link-record') as HTMLButtonElement
    button.click()
    await flush()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
    expect(button.disabled).toBe(false)
  })

  it('neither opens the picker nor links once the owner has moved on', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    let release: (works: { id: string; title: string }[]) => void = () => {}
    window.fetchWorks = vi.fn(() => new Promise<{ id: string; title: string }[]>((resolve) => { release = resolve }))
    window.prksOpenResearchPicker = vi.fn()
    let current = true
    const moving = { ...owner('project-detail'), isCurrent: () => current }
    const el = host()
    presentProjectDetail({ owner: moving, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-link-record') as HTMLButtonElement).click()
    await flush()
    current = false
    release([{ id: 'W-2', title: 'Doktor Faustus' }])
    await flush()
    expect(window.prksOpenResearchPicker).not.toHaveBeenCalled()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
  })

  it('reads references again on reconnect and drops a read sent before the disconnect', async () => {
    const answers: ((value: Response) => void)[] = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve) })))
    let tell: (state: string) => void = () => {}
    window.prksOfflineRuntimeSubscribe = (listener) => {
      tell = listener
      return () => {}
    }
    const row = (title: string) => new Response(JSON.stringify([{
      link_id: 'RL-1', role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: 'RP-1', project_title: title, project_state: 'active',
    }]), { status: 200 })
    const wrapper = mount(ProjectReferencesSection, { props: { targetType: 'work', targetId: 'W-1' } })
    await flush()
    expect(answers).toHaveLength(1)
    tell('offline')
    await flush()
    tell('online')
    await flush()
    expect(answers).toHaveLength(2)
    answers[1](row('After the reconnect'))
    await flush()
    answers[0](row('Before the disconnect'))
    await flush()
    const rows = wrapper.findAll('[data-prks-role="project-reference"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('After the reconnect')
    wrapper.unmount()
  })

  it('neither opens the picker nor links once a read finds the Project gone', async () => {
    const requests = fakeServer({})
    let release: (works: { id: string; title: string }[]) => void = () => {}
    window.fetchWorks = vi.fn(() => new Promise<{ id: string; title: string }[]>((resolve) => { release = resolve }))
    window.prksOpenResearchPicker = vi.fn()
    let project: ProjectDetail | null = detail() as ProjectDetail
    const intents = { owned: () => true } as unknown as ProjectIntents
    const editing = projectEditing(() => project as ProjectDetail, { started: () => 0, landed: () => 0 }, intents)
    const linking = editing.linkRecord(project.questions[0], 'supports')
    await flush()
    project = null
    release([{ id: 'W-2', title: 'Doktor Faustus' }])
    await expect(linking).resolves.toBeNull()
    expect(window.prksOpenResearchPicker).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
  })

  it('creates no question when the owner moved on while the prompt was open', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    let current = true
    window.prksPromptTextDialog = vi.fn(async () => {
      current = false
      return 'Late question'
    })
    const el = host()
    presentProjectDetail({ owner: { ...owner('project-detail'), isCurrent: () => current }, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    ;(el.querySelector('#prks-project-add-question') as HTMLButtonElement).click()
    await flush()
    expect(window.prksPromptTextDialog).toHaveBeenCalled()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
  })

  it('lists the Projects that reference a record, and stays hidden offline or after a failed read', async () => {
    const reference: Reply = {
      status: 200,
      body: [{
        link_id: 'RL-1', role: 'contrary', question_id: 'RQ-2', question_statement: 'No study of the sketches',
        question_kind: 'open_problem', project_id: 'RP-1', project_title: 'Late style', project_state: 'active',
      }],
    }
    let served = reference
    fakeServer({ 'GET /api/projects/references': () => served })
    let tell: (state: string) => void = () => {}
    window.prksOfflineRuntimeSubscribe = (listener) => {
      tell = listener
      return () => {}
    }
    const wrapper = mount(ProjectReferencesSection, { props: { targetType: 'work', targetId: 'W-1' } })
    await flush()
    const row = wrapper.find('[data-prks-role="project-reference"]')
    expect(row.text()).toContain('Late style')
    expect(row.text()).toContain('Open problem: No study of the sketches')
    expect(row.text()).toContain('Contrary')
    tell('offline')
    await flush()
    expect(wrapper.find('[data-prks-project-references]').exists()).toBe(false)
    served = {
      status: 200,
      body: [{
        link_id: 'RL-3', role: 'related', question_id: null, question_statement: null,
        question_kind: null, project_id: 'RP-2', project_title: 'Kafka and the law', project_state: 'active',
      }],
    }
    tell('online')
    await flush()
    const rows = wrapper.findAll('[data-prks-role="project-reference"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('Kafka and the law')
    served = reference
    await refreshProjects()
    await flush()

    window.prksReportClientError = vi.fn()
    served = { status: 503, body: { error: 'Unavailable.' } }
    await refreshProjects()
    await flush()
    expect(wrapper.find('[data-prks-project-references]').exists()).toBe(false)
    expect(window.prksReportClientError).toHaveBeenCalledWith({ kind: 'api_client_error', source: 'projects.fetch' })
    delete window.prksReportClientError
    served = reference
    await refreshProjects()
    await flush()
    expect(wrapper.find('[data-prks-role="project-reference"]').exists()).toBe(true)
    wrapper.unmount()
    delete window.prksOfflineRuntimeSubscribe

    window.prksOfflineRuntimeState = () => 'offline'
    const offline = mount(ProjectReferencesSection, { props: { targetType: 'work', targetId: 'W-1' } })
    await flush()
    expect(offline.find('[data-prks-project-references]').exists()).toBe(false)
    offline.unmount()
    delete window.prksOfflineRuntimeState
  })
})
