import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { prksQueryClient, resetPrksQueryClientForTests } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { dismissRouteSurface, resetRouteSurfaceForTests } from '../../route-surface/lifecycle'
import { mount } from '@vue/test-utils'
import { assessProjectDraftLeave } from './leave'
import ProjectReferencesSection from './ProjectReferencesSection.vue'
import { projectEditing } from './editing'
import { lookRequest } from '../looks/look-request'
import { LINK_RECORDS_MODAL, linkRequest } from './link-records'
import type { ProjectIntents } from './intents'
import {
  ProjectCatalogUnavailable,
  ProjectUnavailable,
  countLinkingProjects,
  moveLinksToCorrection,
  passageLinks,
  projectRecords,
  projectWrite,
  readProjectTitle,
  refreshProjects,
  refreshProjectOperations,
} from './records'
import { NOW, detail, fakeServer, flush, host, owner, type Reply } from './test-support/page'
import { fakeQueue, installProjectState, type QueuedOperation } from './test-support/queue'
import type { ProjectDetail, ProjectReference } from '../../api/projects'
import { presentProjectDetail, presentProjectsIndex, registerProjectsBridge } from './session'

installProjectState()

/** Links a record as the Link records window does. */
async function linkFromWindow(id: string): Promise<string | null> {
  const request = linkRequest.value!
  const answer = await request.link(request.items.find((item) => item.id === id)!)
  await flush()
  return answer
}

afterEach(() => {
  linkRequest.value = null
  sessionStorage.clear()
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
  delete window.prksOfflineReadEntity
  delete window.prksOpenPassagePage
  delete window.prksOpenResearchPicker
  delete (window as { prksOfflineWorksBrowseFetch?: unknown }).prksOfflineWorksBrowseFetch
  delete window.prksConfirmUnsavedRouteLeave
  delete window.prksSync
  delete window.prksOfflineOnMergeLearned
  delete window.prksOfflineRuntimeState
  delete window.prksOfflineRuntimeSubscribe
})

describe('Research Projects session', () => {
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

  it('keeps an open link draft reachable across filters and restores the other rows on clear', async () => {
    vi.stubGlobal('prksNameFilterKey', (value: string) => value.toLowerCase())
    const base = detail(4)
    const links = Array.from({ length: 6 }, (_, i) => ({
      ...base.links[0], id: 'RL-' + i, question_id: null, role: 'related', note: 'Note ' + i,
      target: { ...base.links[0].target, id: 'W-' + i, label: 'Work ' + i },
    }))
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: { ...base, links } }) })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const filter = el.querySelector<HTMLInputElement>('.project-link-filter input')!
    const row = (i: number) => el.querySelector<HTMLElement>('[data-prks-project-link="RL-' + i + '"]')!
    row(0).querySelector<HTMLButtonElement>('.prks-project-link__actions button')!.click()
    await flush()
    const note = row(0).querySelector('textarea')!
    note.value = 'Draft'
    note.dispatchEvent(new Event('input'))
    filter.value = 'note 3'
    filter.dispatchEvent(new Event('input'))
    await flush()
    expect(row(0).style.display).not.toBe('none')
    expect(row(1).style.display).toBe('none')
    expect(row(3).style.display).not.toBe('none')
    expect(el.querySelector('#prks-project-links-h')?.closest('section')?.querySelector('.research-entity__section-count')?.textContent).toBe('6')
    expect(el.querySelector('.prks-scope-line')?.textContent).toMatch(/\b1\D+6\b/)
    expect(el.textContent).not.toContain('No results')
    filter.value = 'absent everywhere'
    filter.dispatchEvent(new Event('input'))
    await flush()
    expect(row(0).style.display).not.toBe('none')
    expect(el.querySelector('.prks-scope-line')?.textContent).toMatch(/\b0\D+6\b/)
    expect(el.textContent).toContain('No results')
    el.querySelector<HTMLButtonElement>('.project-link-filter button')!.click()
    await flush()
    expect(row(0).querySelector('textarea')).toBe(note)
    expect(note.value).toBe('Draft')
    expect(row(1).style.display).not.toBe('none')
    expect(document.activeElement).toBe(filter)
  })

  it('keeps the link search and its focus when a refresh leaves too few links to show it', async () => {
    vi.stubGlobal('prksNameFilterKey', (value: string) => value.toLowerCase())
    const base = detail(4)
    const links = Array.from({ length: 6 }, (_, i) => ({
      ...base.links[0], id: 'RL-' + i, question_id: null, role: 'related', note: 'Note ' + i,
      target: { ...base.links[0].target, id: 'W-' + i, label: 'Work ' + i },
    }))
    let served = links
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: { ...base, links: served } }) })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const filter = el.querySelector<HTMLInputElement>('.project-link-filter input')!
    filter.focus()
    filter.value = 'note 3'
    filter.dispatchEvent(new Event('input'))
    await flush()
    served = links.slice(0, 4)
    await refreshProjects()
    await flush()
    expect(el.querySelectorAll('[data-prks-project-link]')).toHaveLength(4)
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flush()
    expect(el.querySelector('.project-link-filter input')).toBe(filter)
    expect(document.activeElement).toBe(filter)
    const result = el.querySelector<HTMLElement>('[data-prks-project-link] a, [data-prks-project-link] button')!
    result.focus()
    await flush()
    expect(el.querySelector('.project-link-filter input')).toBe(filter)
    result.blur()
    await flush()
    expect(el.querySelector('.project-link-filter')).toBeNull()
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
    vi.stubGlobal('prksIcon', (name: string) => `<svg data-icon="${name}"></svg>`)
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()

    const row = el.querySelector('[data-prks-project-link="RL-1"]')!
    expect(row.querySelector('.prks-project-link__title')?.textContent).toBe('Unnamed person')
    expect(row.querySelector('.prks-project-link__kind')).toBeNull()
    expect(row.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe('Unnamed person')
    const remove = row.querySelector('[data-prks-role="project-link-remove"]')!
    expect(remove.getAttribute('title')).toBe('Remove link')
    expect(remove.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('x')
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

  it('sends no question delete once a read during the confirm found the Project gone', async () => {
    const requests = fakeServer({})
    let project: ProjectDetail | null = detail(4) as ProjectDetail
    const intents = { confirm: async () => { project = null; return true } } as unknown as ProjectIntents
    const editing = projectEditing(project.id, () => project as ProjectDetail, intents)
    await expect(editing.deleteQuestion((detail(4) as ProjectDetail).questions[0])).resolves.toBeNull()
    expect(requests).toHaveLength(0)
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
    const groupNames = new Set<string>()
    for (const el of panes) {
      const groups = el.querySelectorAll('[role="radiogroup"]')
      expect(groups).toHaveLength(2)
      for (const group of groups) {
        const inputs = group.querySelectorAll<HTMLInputElement>('input[type="radio"]')
        expect(inputs).toHaveLength(4)
        expect([...inputs].every((input) => input.name === group.id)).toBe(true)
        expect(group.querySelectorAll(':checked')).toHaveLength(1)
        groupNames.add(group.id)
      }
      const labels = el.querySelectorAll<HTMLLabelElement>('form label[for]')
      expect(labels.length).toBeGreaterThan(5)
      for (const label of labels) {
        expect(document.querySelectorAll(`[id="${label.htmlFor}"]`)).toHaveLength(1)
        expect(el.contains(document.getElementById(label.htmlFor))).toBe(true)
      }
    }
    expect(groupNames.size).toBe(4)
    panes[0]!.querySelector<HTMLInputElement>('input[value="paused"]')!.click()
    await flush()
    expect(panes[0]!.querySelector('input[value="paused"]:checked')).not.toBeNull()
    expect(panes[1]!.querySelector('input[value="active"]:checked')).not.toBeNull()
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

  it('reads the Project again once the server refuses one of its changes', async () => {
    let served = detail(4)
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    let hear: (event?: unknown) => void = () => {}
    window.prksSync = { subscribe: vi.fn((listener) => { hear = listener; return () => {} }) }
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    const before = reads()
    served = { ...detail(5), title: 'Named elsewhere' }
    hear({
      refused: {
        operation: 'SET_PROJECT_FIELDS',
        entity_type: 'project',
        entity_id: 'RP-1',
        status: 'conflict',
        payload: { fields: { title: 'Mine' } },
        server_result: { code: 'REVISION_CONFLICT' },
      },
    })
    await flush()
    expect(reads()).toBe(before + 1)
    expect(el.textContent).toContain('Named elsewhere')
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
    vi.stubGlobal('prksCopyTextToClipboard', writeText)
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
    expect(el.textContent).toContain('Research Project not found')
  })

  it('answers no title once PRKS answers that the Project is gone', async () => {
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: null, source: 'server' as const }))
    registerProjectsBridge(window)
    await expect(window.prksReadProjectTitle?.('RP-9')).resolves.toBeNull()
  })

  it('sends nothing when the window opens, and frees the button', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    vi.stubGlobal('openModal', vi.fn())
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const button = el.querySelector('#prks-project-link-record') as HTMLButtonElement
    button.click()
    await flush()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
    expect(button.disabled).toBe(false)
  })

  it('does not open the window once the owner has moved on', async () => {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    let release: (works: { id: string; title: string }[]) => void = () => {}
    window.prksOfflineWorksBrowseFetch = vi.fn(
      () => new Promise<{ value: { id: string; title: string }[] }>((resolve) => { release = (value) => resolve({ value }) }),
    )
    vi.stubGlobal('openModal', vi.fn())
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
    expect(window.openModal).not.toHaveBeenCalled()
    expect(requests.some((request) => request.init.method === 'POST')).toBe(false)
  })

  it('opens the page of a linked Passage while the file still holds its document', async () => {
    const passage = (id: string, state: 'current' | 'replaced') => ({
      id: `RL-${id}`, question_id: null, role: 'related', locator: '', note: '', revision: 0, created_at: NOW, updated_at: NOW,
      target: {
        type: 'passage', id, label: id, kind: null, project_id: null, project_title: null,
        passage: {
          title: '', quote: id, work_id: 'W-7', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true, asset_state: 'active',
          source_sha256: 'hash-1', source_state: state, page_index_start: 4, page_index_end: 4,
          page_label_start: '3', page_label_end: '3', chapter: null,
        },
      },
    })
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: { ...detail(), links: [passage('PS-1', 'current'), passage('PS-2', 'replaced')] } }) })
    window.prksOpenPassagePage = vi.fn()
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const opens = el.querySelectorAll<HTMLButtonElement>('[data-prks-role="project-link-show-page"]')
    expect(opens).toHaveLength(1)
    expect(opens[0].closest('[data-prks-project-link]')?.getAttribute('data-prks-project-link')).toBe('RL-PS-1')
    expect(opens[0].textContent?.trim()).toBe('Go to page')
    expect(opens[0].classList).not.toContain('prks-btn--compact')
    opens[0].click()
    expect(window.prksOpenPassagePage).toHaveBeenCalledWith('W-7', 'AS-1', 4, { passage: 'PS-1', source_sha256: 'hash-1' })
  })

  it('shows the whole quote of an untitled Passage with a copy button and names its Work as the link', async () => {
    const quote = 'Opening words ' + 'word '.repeat(80) + 'closing words'
    const link = {
      id: 'RL-1', question_id: null, role: 'related', locator: '', note: '', revision: 0, created_at: NOW, updated_at: NOW,
      target: {
        type: 'passage', id: 'PS-1', label: quote.slice(0, 80), kind: null, project_id: null, project_title: null,
        passage: {
          title: '', quote, work_id: 'W-7', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true, asset_state: 'active',
          source_sha256: 'hash-1', source_state: 'current', page_index_start: 4, page_index_end: 4,
          page_label_start: '3', page_label_end: '3', chapter: null,
        },
      },
    }
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: { ...detail(), links: [link] } }) })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const row = el.querySelector('[data-prks-project-link="RL-1"]')!
    expect(row.querySelector('.prks-project-link__title')?.textContent).toBe('Prisms')
    expect(row.querySelector('.prks-project-link__kind')?.textContent).not.toContain('Prisms')
    expect(row.querySelector('[data-prks-role="whole-quote"]')?.textContent).toContain('closing words')
    expect(row.querySelector('[data-prks-role="copy-quote"]')?.getAttribute('aria-label'))
      .toBe('Copy quote from the Passage “Opening words word word word word word word word word word…”')
  })

  it('counts the Projects that link a record with the links this device still sends', async () => {
    fakeQueue()
    const store = window.prksSync!.store as unknown as {
      createProjectLink(projectId: string, link: object, context: object): Promise<unknown>
    }
    await store.createProjectLink('RP-3', { target: { type: 'passage', id: 'PS-1' } }, { label: 'quote' })
    const reference = (projectId: string) => ({
      link_id: `RL-${projectId}`, role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: projectId, project_title: projectId, project_state: 'active',
    })
    let source: 'server' | 'cache' = 'server'
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [reference('RP-1'), reference('RP-1')], source }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(2)
    source = 'cache'
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBeNull()
  })

  it('queues a move of each chosen link and lists the links of both Passages with the moves this device still sends', async () => {
    const queue = fakeQueue()
    const reference = (projectId: string): ProjectReference => ({
      link_id: `RL-${projectId}`, role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: projectId, project_title: projectId, project_state: 'active',
    })
    const read: Record<string, unknown[]> = { 'passage:PS-1': [reference('RP-1'), reference('RP-2')], 'passage:PS-2': [] }
    window.prksOfflineReadEntity = vi.fn(async (_kind: string, id: string) => ({ value: read[id], source: 'server' as const }))
    const client = prksQueryClient()
    client.setQueryData(prksQueryKeys.projects.detail('RP-1'), {
      ...detail(), id: 'RP-1', title: 'RP-1',
      links: [{ ...detail().links[0], id: 'RL-RP-1', question_id: null, target: { type: 'passage', id: 'PS-1' } }],
    })
    await moveLinksToCorrection([reference('RP-1')], 'PS-2', { label: 'Right', kind: null })
    expect(queue.last('MOVE_PROJECT_LINK')).toMatchObject({
      entity_id: 'RL-RP-1', payload: { project_id: 'RP-1', passage_id: 'PS-2' },
      local_context: { label: 'Right', reference: { role: 'related', question_id: null, project_title: 'RP-1', project_state: 'active' } },
    })
    await expect(passageLinks('PS-1')).resolves.toEqual([reference('RP-2')])
    expect((await passageLinks('PS-2')).map((row) => [row.link_id, row.project_id])).toEqual([['RL-RP-1', 'RP-1']])
    // A move in a Project this device has not read counts too.
    await moveLinksToCorrection([reference('RP-9')], 'PS-2', { label: 'Right', kind: null })
    await expect(countLinkingProjects('passage', 'PS-2')).resolves.toBe(2)
    expect((await passageLinks('PS-2')).map((row) => [row.link_id, row.project_title]))
      .toEqual([['RL-RP-1', 'RP-1'], ['RL-RP-9', 'RP-9']])
  })

  it('lists the waiting links of a capture that was never read, and refuses an unread Passage the server holds', async () => {
    fakeQueue()
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: null, source: 'unavailable' as const }))
    const reference: ProjectReference = {
      link_id: 'RL-1', role: 'supports', question_id: 'RQ-1', question_statement: 'Said?', question_kind: 'question',
      project_id: 'RP-1', project_title: 'Unread', project_state: 'active',
    }
    await moveLinksToCorrection([reference], 'PS-NEW', { label: 'New', kind: null })
    expect((await passageLinks('PS-NEW', true)).map((row) => [row.link_id, row.role, row.question_statement]))
      .toEqual([['RL-1', 'supports', 'Said?']])
    await expect(passageLinks('PS-NEW')).rejects.toBeInstanceOf(ProjectUnavailable)
  })

  it('queues the moves of one choice in one store write', async () => {
    const queue = fakeQueue()
    const write = vi.spyOn(queue.store, 'moveProjectLinks')
    const reference = (projectId: string): ProjectReference => ({
      link_id: `RL-${projectId}`, role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: projectId, project_title: projectId, project_state: 'active',
    })
    await moveLinksToCorrection([reference('RP-1'), reference('RP-2')], 'PS-2', { label: 'Right', kind: null })
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0].map((move) => [move.project_id, move.link_id, move.passage_id]))
      .toEqual([['RP-1', 'RL-RP-1', 'PS-2'], ['RP-2', 'RL-RP-2', 'PS-2']])
  })

  it('offers no links to move when the waiting changes cannot be read', async () => {
    const queue = fakeQueue()
    const reference: ProjectReference = {
      link_id: 'RL-1', role: 'related', question_id: null, question_statement: null, question_kind: null,
      project_id: 'RP-1', project_title: 'RP-1', project_state: 'active',
    }
    await queue.store.deleteProjectRecord('link', 'RP-1', 'RL-1', 'quote')
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [reference], source: 'server' as const }))
    await expect(passageLinks('PS-1')).resolves.toEqual([])
    const read = window.prksProjectOperations
    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    onTestFinished(() => {
      window.prksProjectOperations = read
    })
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: null, source: 'unavailable' as const }))
    await expect(passageLinks('PS-NEW', true)).rejects.toBeInstanceOf(ProjectUnavailable)
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [reference], source: 'server' as const }))
    await expect(passageLinks('PS-1')).rejects.toBeInstanceOf(ProjectUnavailable)
  })

  it('counts a link that a waiting move takes to another Passage: the server holds it here until the move is answered', async () => {
    const queue = fakeQueue()
    const reference: ProjectReference = {
      link_id: 'RL-1', role: 'related', question_id: null, question_statement: null, question_kind: null,
      project_id: 'RP-1', project_title: 'RP-1', project_state: 'active',
    }
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [reference], source: 'server' as const }))
    await moveLinksToCorrection([reference], 'PS-2', { label: 'Right', kind: null })
    const waiting = await queue.store.createProjectLink('RP-2', { target: { type: 'passage', id: 'PS-1' } }, { label: 'quote' })
    await moveLinksToCorrection([{ ...reference, link_id: (waiting as QueuedOperation).entity_id, project_id: 'RP-2' }],
      'PS-2', { label: 'Right', kind: null })
    await expect(passageLinks('PS-1')).resolves.toEqual([])
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(2)
  })

  it('reads the links again when a move is answered while they are read', async () => {
    const reference: ProjectReference = {
      link_id: 'RL-1', role: 'related', question_id: null, question_statement: null, question_kind: null,
      project_id: 'RP-1', project_title: 'RP-1', project_state: 'active',
    }
    const held = (before: boolean) => (id: string) => ((id === 'passage:PS-1') === before ? [reference] : [])
    for (const [passageId, listed] of [['PS-1', []], ['PS-2', ['RL-1']]] as const) {
      resetPrksQueryClientForTests()
      const queue = fakeQueue()
      window.prksOfflineReadEntity = vi.fn(async (_kind: string, id: string) => ({ value: held(true)(id), source: 'server' as const }))
      await moveLinksToCorrection([reference], 'PS-2', { label: 'Right', kind: null })
      const move = queue.last('MOVE_PROJECT_LINK') as QueuedOperation
      let answer: (value: unknown) => void = () => undefined
      window.prksOfflineReadEntity = vi.fn(
        () => new Promise<{ value: unknown; source: 'server' }>((resolve) => (answer = resolve as (value: unknown) => void)),
      )
      const links = passageLinks(passageId)
      await flush()
      queue.acknowledge(move)
      window.prksOfflineReadEntity = vi.fn(async (_kind: string, id: string) => ({ value: held(false)(id), source: 'server' as const }))
      answer({ value: held(true)(`passage:${passageId}`), source: 'server' })
      expect((await links).map((row) => row.link_id)).toEqual(listed)
    }
  })

  it('does not know the count when a link is acknowledged while the references are read', async () => {
    const reference = { link_id: 'RL-1', role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: 'RP-3', project_title: 'RP-3', project_state: 'active' }
    const sends = [
      (queue: ReturnType<typeof fakeQueue>, op: QueuedOperation) => queue.acknowledge(op),
      (queue: ReturnType<typeof fakeQueue>, op: QueuedOperation) => {
        // Another tab sent it: the queue drops it before this tab hears the relayed answer.
        op.status = 'acknowledged'
        queue.rows.splice(queue.rows.indexOf(op), 1)
      },
      async (queue: ReturnType<typeof fakeQueue>) => {
        // Queued and sent while the references are read: no queue read holds it.
        queue.acknowledge(await queue.store.createProjectLink('RP-4', { target: { type: 'passage', id: 'PS-1' } }, { label: 'quote' }) as QueuedOperation)
      },
    ]
    for (const send of sends) {
      resetPrksQueryClientForTests()
      const queue = fakeQueue()
      const link = await queue.store.createProjectLink('RP-3', { target: { type: 'passage', id: 'PS-1' } }, { label: 'quote' })
      let answer: (value: unknown) => void = () => undefined
      window.prksOfflineReadEntity = vi.fn(
        () => new Promise<{ value: unknown; source: 'server' }>((resolve) => (answer = resolve as (value: unknown) => void)),
      )
      const counted = countLinkingProjects('passage', 'PS-1')
      await flush()
      expect(window.prksOfflineReadEntity).toHaveBeenCalledWith('project-references', 'passage:PS-1',
        expect.any(String), expect.objectContaining({ requestPolicy: { dedupe: false } }))
      await send(queue, link as QueuedOperation)
      answer({ value: [], source: 'server' })
      await expect(counted).resolves.toBeNull()
      window.prksOfflineReadEntity = vi.fn(async () => ({ value: [reference], source: 'server' as const }))
      await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
    }
  })

  it('does not count a refused or removed link to a Project this device has not read', async () => {
    const queue = fakeQueue()
    const link = (projectId: string, questionId: string | null = null) =>
      queue.store.createProjectLink(projectId, { target: { type: 'passage', id: 'PS-1' }, question_id: questionId }, { label: 'quote' })
    queue.refuse(await link('RP-3'), { code: 'TARGET_NOT_FOUND' })
    await link('RP-4')
    await queue.store.deleteProjectRecord('project', 'RP-4', 'RP-4', 'Gone')
    await link('RP-5', 'RQ-5')
    await queue.store.deleteProjectRecord('question', 'RP-5', 'RQ-5', 'Gone')
    const sent = await link('RP-6')
    sent.attempt_count = 1
    await queue.store.deleteProjectRecord('link', 'RP-6', sent.entity_id, 'quote')
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(0)
    await link('RP-7')
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
    const moving = await link('RP-8')
    await queue.store.moveProjectLinks([{ project_id: 'RP-8', link_id: moving.entity_id, passage_id: 'PS-2', context: { label: 'Right', passage: {} } }])
    // Until the move is answered, the link may stay on this Passage.
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(2)
  })

  it('counts a moved link for each Passage its waiting moves name', async () => {
    const queue = fakeQueue()
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    await queue.store.moveProjectLinks([{ project_id: 'RP-9', link_id: 'RL-9', passage_id: 'PS-B', context: { label: 'Right', passage: {} } }])
    await queue.store.moveProjectLinks([{ project_id: 'RP-9', link_id: 'RL-9', passage_id: 'PS-C', context: { label: 'Right', passage: {} } }])
    await expect(countLinkingProjects('passage', 'PS-B')).resolves.toBe(1)
    await expect(countLinkingProjects('passage', 'PS-C')).resolves.toBe(1)
    await expect(countLinkingProjects('passage', 'PS-D')).resolves.toBe(0)
  })

  it('does not count a waiting link under a question whose parent is being deleted', async () => {
    const queue = fakeQueue()
    const held = detail() as ProjectDetail
    held.questions.push({ ...held.questions[0], id: 'RQ-3', parent_question_id: 'RQ-1', order_index: 3 })
    prksQueryClient().setQueryData(prksQueryKeys.projects.detail('RP-1'), held)
    await queue.store.createProjectLink('RP-1', { target: { type: 'passage', id: 'PS-1' }, question_id: 'RQ-3' }, { label: 'quote' })
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
    await queue.store.deleteProjectRecord('question', 'RP-1', 'RQ-1', 'Gone')
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(0)
  })

  it('does not know the count while a waiting question deletion names a Project this device has not read', async () => {
    const queue = fakeQueue()
    await queue.store.createProjectLink('RP-8', { target: { type: 'passage', id: 'PS-1' }, question_id: 'RQ-9' }, { label: 'quote' })
    await queue.store.deleteProjectRecord('question', 'RP-8', 'RQ-8', 'Gone')
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBeNull()
  })

  it('does not know the count while a waiting question deletion names a Project held only in the list', async () => {
    const queue = fakeQueue()
    prksQueryClient().setQueryData(prksQueryKeys.projects.list(), [{
      id: 'RP-1', title: 'Late style', purpose: '', state: 'active', color: '', symbol: '', revision: 0, question_count: 2,
      open_question_count: 1, open_problem_count: 1, link_count: 0, created_at: NOW, updated_at: NOW,
    }])
    await queue.store.createProjectLink('RP-1', { target: { type: 'passage', id: 'PS-1' }, question_id: 'RQ-3' }, { label: 'quote' })
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
    await queue.store.deleteProjectRecord('question', 'RP-1', 'RQ-1', 'Gone')
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBeNull()
  })

  it('does not know the count while a waiting question deletion may hold a stored link of a Project held only in the list', async () => {
    const queue = fakeQueue()
    prksQueryClient().setQueryData(prksQueryKeys.projects.list(), [{
      id: 'RP-1', title: 'Late style', purpose: '', state: 'active', color: '', symbol: '', revision: 0, question_count: 2,
      open_question_count: 1, open_problem_count: 1, link_count: 1, created_at: NOW, updated_at: NOW,
    }])
    const reference = (questionId: string | null) => ({
      link_id: `RL-${questionId ?? 'P'}`, role: 'related', question_id: questionId, question_statement: null,
      question_kind: null, project_id: 'RP-1', project_title: 'Late style', project_state: 'active',
    })
    let rows = [reference('RQ-2')]
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: rows, source: 'server' as const }))
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
    await queue.store.deleteProjectRecord('question', 'RP-1', 'RQ-1', 'Parent')
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBeNull()
    rows = [reference('RQ-2'), reference(null)]
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
  })

  it('keeps the count when a link on the Project itself counts it whatever a question deletion removes', async () => {
    const queue = fakeQueue()
    prksQueryClient().setQueryData(prksQueryKeys.projects.list(), [{
      id: 'RP-1', title: 'Late style', purpose: '', state: 'active', color: '', symbol: '', revision: 0, question_count: 2,
      open_question_count: 1, open_problem_count: 1, link_count: 1, created_at: NOW, updated_at: NOW,
    }])
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [{
      link_id: 'RL-P', role: 'related', question_id: null, question_statement: null,
      question_kind: null, project_id: 'RP-1', project_title: 'Late style', project_state: 'active',
    }], source: 'server' as const }))
    await queue.store.createProjectLink('RP-1', { target: { type: 'passage', id: 'PS-1' }, question_id: 'RQ-3' }, { label: 'quote' })
    await queue.store.deleteProjectRecord('question', 'RP-1', 'RQ-1', 'Parent')
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBe(1)
  })

  it('does not know the count when the waiting links cannot be read', async () => {
    const queue = fakeQueue()
    await queue.store.createProjectLink('RP-7', { target: { type: 'passage', id: 'PS-1' } }, { label: 'quote' })
    window.prksOfflineReadEntity = vi.fn(async () => ({ value: [], source: 'server' as const }))
    const read = window.prksProjectOperations
    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    onTestFinished(() => {
      window.prksProjectOperations = read
    })
    await expect(countLinkingProjects('passage', 'PS-1')).resolves.toBeNull()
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

  it('does not open the window once a read finds the Project gone', async () => {
    const requests = fakeServer({})
    let release: (works: { id: string; title: string }[]) => void = () => {}
    window.prksOfflineWorksBrowseFetch = vi.fn(
      () => new Promise<{ value: { id: string; title: string }[] }>((resolve) => { release = (value) => resolve({ value }) }),
    )
    vi.stubGlobal('openModal', vi.fn())
    let project: ProjectDetail | null = detail() as ProjectDetail
    const intents = { owned: () => true } as unknown as ProjectIntents
    const editing = projectEditing(project.id, () => project as ProjectDetail, intents)
    const linking = editing.linkRecord(project.questions[0], 'supports')
    await flush()
    project = null
    release([{ id: 'W-2', title: 'Doktor Faustus' }])
    await expect(linking).resolves.toBeNull()
    expect(window.openModal).not.toHaveBeenCalled()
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


  it('combines project state with text search and clears stale filters when the list changes', async () => {
    vi.stubGlobal('prksNameFilterKey', (value: string) => value.toLowerCase())
    vi.stubGlobal('prksCanonicalConceptName', (value: string) => value.trim())
    const base = { ...detail(1), question_count: 0, open_question_count: 0, open_problem_count: 0, link_count: 0 }
    const projects = [
      { ...base, title: 'Survey', state: 'paused' },
      { ...base, id: 'RP-2', title: 'Atlas', state: 'active' },
    ]
    fakeServer({ 'GET /api/projects': () => ({ status: 200, body: projects.slice() }) })
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    const radios = el.querySelectorAll<HTMLInputElement>('.project-states input[type=radio]')
    expect([...radios].map(radio => radio.value)).toEqual(['all', 'active', 'paused'])
    radios[2].click()
    await flush()
    const rows = () => el.querySelector('#prks-project-rows')!.textContent
    expect(rows()).toContain('Survey')
    expect(rows()).not.toContain('Atlas')
    const input = el.querySelector<HTMLInputElement>('#prks-project-search')!
    input.value = 'Atlas'
    input.dispatchEvent(new Event('input'))
    await flush()
    expect(el.querySelector('[data-research-search-clear]')).not.toBeNull()
    expect(radios[2].checked).toBe(true)
    radios[0].click()
    await flush()
    expect(input.value).toBe('Atlas')
    expect(el.querySelector('[data-prks-role="project-row"]')?.textContent).toContain('Atlas')
    radios[2].click()
    await flush()
    expect(input.value).toBe('Atlas')
    expect(el.querySelector('[data-research-search-clear]')).not.toBeNull()
    radios[2].focus()
    projects.shift()
    await prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.projects.list() })
    await flush()
    expect(el.querySelector('.project-states')).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('Atlas')
    expect(el.querySelector('[data-prks-role="project-row"]')?.textContent).toContain('Atlas')
  })

  it('creates a Project in the queue, lists it at once and opens it', async () => {
    fakeServer({
      'GET /api/projects': () => ({
        status: 200,
        body: [{
          id: 'RP-1', title: 'Late style', purpose: '', state: 'paused', color: '', symbol: '', revision: 0, question_count: 3,
          open_question_count: 2, open_problem_count: 0, link_count: 1, created_at: NOW, updated_at: NOW,
        }],
      }),
    })
    const queue = fakeQueue()
    window.prksPromptTextDialog = vi.fn(async () => '  Kafka and the law ')
    window.prksNavigate = vi.fn()
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    const titles = () => [...el.querySelectorAll('[data-prks-role="project-row"]')].map((row) => row.textContent)
    expect(titles()).toHaveLength(1)
    expect(titles()[0]).toContain('3 questions')
    ;(el.querySelector('#prks-project-new') as HTMLButtonElement).click()
    await flush()
    const create = queue.last('CREATE_PROJECT')
    expect(create.payload).toMatchObject({ title: 'Kafka and the law' })
    expect(queue.changed).toHaveBeenCalled()
    expect(window.prksNavigate).toHaveBeenCalledWith(`#/projects/${create.entity_id}`, { tabId: 'tab-1' })
    // ASCII-lowercased title order, as the server lists.
    expect(titles().map((text) => (text ?? '').includes('Kafka'))).toEqual([true, false])
  })

  it('says that a list or a Project without a copy is not available offline, and reads it after the reconnect', async () => {
    let answers = false
    fakeServer({
      'GET /api/projects': () => answers ? { status: 200, body: [] } : { status: 400, body: { error: 'No answer.' } },
      'GET /api/projects/p-1': () => answers ? { status: 404, body: { error: 'Gone.' } } : { status: 400, body: { error: 'No answer.' } },
    })
    fakeQueue()
    const listeners: ((state: string) => void)[] = []
    window.prksOfflineRuntimeState = () => (answers ? 'online' : 'offline') as never
    window.prksOfflineRuntimeSubscribe = ((listener: (state: string) => void) => {
      listeners.push(listener)
      return () => undefined
    }) as never
    const list = host()
    presentProjectsIndex({ owner: owner('projects'), host: list, generation: 1 })
    const detail = host()
    presentProjectDetail({ owner: owner('project-detail'), host: detail, projectId: 'p-1', generation: 1 })
    await flush();
    expect(list.querySelector('[data-prks-page-state="offline"]')?.textContent).toContain('Projects not available offline')
    // Its own read starts again on the reconnect, so the pane is not rendered again.
    expect(list.querySelector('[data-prks-role="offline-unavailable"]')).toBeNull()
    expect(list.textContent).not.toContain('Could not load')
    expect(list.textContent).not.toContain('No Research Projects yet')
    expect(detail.querySelector('[data-prks-page-state="unsaved"]')?.textContent).toContain('Research Project not available offline')
    expect(detail.textContent).not.toContain('Could not load')

    answers = true
    for (const listener of listeners) listener('online')
    await flush()
    expect(list.querySelector('[data-prks-page-state]')).toBeNull()
    expect(list.textContent).toContain('No Research Projects yet')
    expect(detail.querySelector('[data-prks-page-state="missing"]')?.textContent).toContain('Research Project not found')
  })

  it('lists a Project made on this device while PRKS does not answer', async () => {
    fakeServer({ 'GET /api/projects': () => ({ status: 503, body: { error: 'Unavailable.' } }) })
    fakeQueue()
    await (window.prksSync!.store as unknown as { createProject(fields: object): Promise<unknown> }).createProject({ title: 'Offline idea' })
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    expect(el.querySelector('[data-prks-role="project-row"]')?.textContent).toContain('Offline idea')
    expect(el.querySelector('[data-prks-page-state]')).toBeNull()
  })

  it('opens a Project made on this device before the server has it, and names its tab', async () => {
    fakeServer({})
    const queue = fakeQueue()
    registerProjectsBridge(window)
    const store = window.prksSync!.store as unknown as {
      createProject(fields: object): Promise<{ entity_id: string }>
      createProjectQuestion(projectId: string, fields: object): Promise<unknown>
    }
    const { entity_id: id } = await store.createProject({ title: 'Offline idea' })
    await store.createProjectQuestion(id, { statement: 'Why now?' })
    await expect(window.prksReadProjectTitle?.(id)).resolves.toBe('Offline idea')
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: id, generation: 1 })
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Offline idea')
    expect(el.querySelector('[data-prks-project-question] .prks-project-question__statement')?.textContent).toBe('Why now?')
    expect(queue.rows).toHaveLength(2)
  })

  it('shows no Project and no list row when a creation is answered after the Project went', async () => {
    let fail = false
    fakeServer({
      'GET /api/projects': () => (fail ? { status: 503, body: { error: 'Unavailable.' } } : { status: 200, body: [] }),
    })
    const queue = fakeQueue()
    const store = window.prksSync!.store as unknown as { createProject(fields: object): Promise<QueuedOperation> }
    const create = await store.createProject({ title: 'Short-lived' })
    const el = host()
    presentProjectsIndex({ owner: owner('projects'), host: el, generation: 1 })
    await flush()
    expect(el.querySelector('[data-prks-role="project-row"]')?.textContent).toContain('Short-lived')
    const key = prksQueryKeys.projects.detail(create.entity_id)
    prksQueryClient().setQueryData(key, null)
    fail = true
    queue.acknowledge(create, { project_id: create.entity_id, project_absent: true })
    await flush()
    expect(prksQueryClient().getQueryData(key)).toBeNull()
    expect(el.querySelector('[data-prks-role="project-row"]')).toBeNull()
  })

  it('paints the copy this device kept when PRKS does not answer, and a load error when it has none', async () => {
    fakeQueue()
    const kept = detail(4)
    window.prksOfflineReadEntity = vi.fn(async (_kind: string, id: string) =>
      id === 'RP-1'
        ? { value: kept as unknown, source: 'cache' as const }
        : { value: null, source: 'unavailable' as const })
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Late style')
    expect(window.prksOfflineReadEntity).toHaveBeenCalledWith(
      'project', 'RP-1', '/api/projects/RP-1', expect.objectContaining({ preferCacheWhenOffline: true }),
    )
    const other = host()
    presentProjectDetail({ owner: { ...owner('project-detail'), tabId: 'tab-2' }, host: other, projectId: 'RP-9', generation: 1 })
    await flush()
    expect(other.textContent).toContain('Could not load this Research Project')
  })

  async function openDetail(served: () => unknown = () => detail(4)) {
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served() }) })
    const queue = fakeQueue()
    const tab = owner('project-detail')
    const el = host()
    presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    const reads = () => requests.filter((request) => request.key === 'GET /api/projects/RP-1').length
    return { queue, el, tab, reads }
  }

  function type(input: Element | null, value: string): void {
    const field = input as HTMLInputElement | HTMLTextAreaElement
    field.value = value
    field.dispatchEvent(new Event('input'))
  }

  async function editOverview(el: HTMLElement, title: string): Promise<void> {
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(el.querySelector('[data-project-editor=overview] [data-field=title]'), title)
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()
  }

  it('finds nested questions, open problems and their evidence without losing an open draft', async () => {
    vi.stubGlobal('prksNormalizeConceptKey', (value: string) => value.trim().toLowerCase())
    vi.stubGlobal('prksCanonicalConceptName', (value: string) => value.trim())
    const base = detail(4)
    const child = { ...base.questions[0], id: 'RQ-3', parent_question_id: 'RQ-1', statement: 'Which manuscript?',
      resolution: 'Unrelated details. '.repeat(30) + 'The sketches are dated.' }
    const { el, reads } = await openDetail(() => ({ ...base, questions: [...base.questions, child] }))
    const before = reads()
    const button = (selector: string) => el.querySelector<HTMLButtonElement>(selector)!
    const input = () => el.querySelector<HTMLInputElement>('[data-project-find] input')!
    const key = (key: string) => input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    button('#prks-project-overview-edit').click()
    await flush()
    const draft = el.querySelector<HTMLInputElement>('[data-project-editor=overview] [data-field=title]')!
    type(draft, 'New project title')
    button('[data-project-find-open]').click()
    await flush()
    expect(document.activeElement).toBe(input())
    type(input(), 'SKETCHES')
    await flush()
    const rows = el.querySelectorAll('[data-project-find-result]')
    expect(rows).toHaveLength(3)
    expect(rows[0].textContent).toContain('The sketches are dated.')
    expect(rows[0].textContent).toContain('What is late style?')
    expect(rows[2].textContent).toContain('Reads the sketches.')
    key('Enter')
    await flush()
    expect(document.activeElement).toBe(el.querySelector('[data-prks-project-question="RQ-3"] > [data-project-match]'))
    button('[aria-label="Previous result"]').click()
    await flush()
    expect(document.activeElement).toBe(el.querySelector('[data-prks-project-link="RL-1"] > [data-project-match]'))
    button('[aria-label="Back to results"]').click()
    await flush()
    expect(input().value).toBe('SKETCHES')
    expect(document.activeElement).toBe(el.querySelectorAll('[data-project-find-result]')[2])
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.activeElement).toBe(input())
    expect(input().value).toBe('')
    type(input(), 'SKETCHES')
    await flush()
    key('Escape')
    await flush()
    expect(input().value).toBe('')
    key('Escape')
    await flush()
    expect(document.activeElement).toBe(button('[data-project-find-open]'))
    expect(draft.isConnected).toBe(true)
    expect(draft.value).toBe('New project title')
    expect(reads()).toBe(before)
  })

  it('highlights the original spelling when folded search offsets expand', async () => {
    vi.stubGlobal('prksNormalizeConceptKey', (value: string) => value.toLowerCase().replaceAll('ß', 'ss'))
    vi.stubGlobal('prksCanonicalConceptName', (value: string) => value.trim())
    const { el } = await openDetail(() => detail(4, 'Fuß der Straße im Plan'))
    el.querySelector<HTMLButtonElement>('[data-project-find-open]')!.click()
    await flush()
    type(el.querySelector('[data-project-find] input'), 'strasse')
    await flush()
    expect(el.querySelector('[data-project-find-result] mark')?.textContent).toBe('Straße')
    expect(el.querySelector('[data-project-find-result]')?.textContent).toContain('Fuß der Straße im Plan')
  })

  it('reveals a project record hidden by the section filter and retires a removed match', async () => {
    vi.stubGlobal('prksNormalizeConceptKey', (value: string) => value.toLowerCase())
    vi.stubGlobal('prksCanonicalConceptName', (value: string) => value.trim())
    const base = detail(4)
    const links = Array.from({ length: 6 }, (_, i) => ({
      ...base.links[0], id: 'RL-' + i, question_id: null, role: 'related', locator: 'folio ' + i,
    }))
    const { el } = await openDetail(() => ({ ...base, links }))
    const filter = el.querySelector<HTMLInputElement>('.project-link-filter input')!
    type(filter, 'folio 2')
    el.querySelector<HTMLButtonElement>('[data-project-find-open]')!.click()
    await flush()
    type(el.querySelector('[data-project-find] input'), 'folio 2')
    await flush()
    el.querySelector<HTMLButtonElement>('[data-project-find-result]')!.click()
    await flush()
    expect(filter.value).toBe('folio 2')
    expect(el.querySelector('[data-prks-project-link="RL-2"] [data-project-match]')).toBe(document.activeElement)
    el.querySelector<HTMLButtonElement>('[aria-label="Back to results"]')!.click()
    await flush()
    type(el.querySelector('[data-project-find] input'), 'folio 4')
    await flush()
    const result = el.querySelector<HTMLButtonElement>('[data-project-find-result]')!
    result.click()
    await flush()
    expect(filter.value).toBe('')
    const row = el.querySelector<HTMLElement>('[data-prks-project-link="RL-4"]')!
    expect(row.style.display).not.toBe('none')
    expect(row.querySelector('[data-project-match]')).toBe(document.activeElement)
    links.splice(4, 1)
    await refreshProjects()
    await flush()
    expect(el.querySelector('[data-project-match]')).toBeNull()
  })

  it('keeps one overview heading and returns focus to Edit on cancel', async () => {
    const { el } = await openDetail(() => detail(4))
    const edit = () => el.querySelector<HTMLButtonElement>('#prks-project-overview-edit')!
    edit().click()
    await flush()
    expect(el.querySelectorAll('#prks-project-overview-h')).toHaveLength(1)
    const cancel = el.querySelector<HTMLButtonElement>('[data-project-editor=overview] .prks-project-form__actions button[type=button]')!
    cancel.focus()
    cancel.click()
    await flush()
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    expect(document.activeElement).toBe(edit())
  })

  it('queues one edit with the changed fields on the revision read, and shows it at once', async () => {
    let served = detail(4)
    const { queue, el, reads } = await openDetail(() => served)
    await editOverview(el, 'Later style')
    const edit = queue.last('SET_PROJECT_FIELDS')
    expect(edit).toMatchObject({ entity_id: 'RP-1', base_revision: 4, payload: { fields: { title: 'Later style' } } })
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Later style')

    // The acknowledgement paints the change before the queue drops it, then the page reads again.
    const before = reads()
    served = detail(5, 'Later style')
    queue.acknowledge(edit, { project_id: 'RP-1', server_revision: 5 })
    expect(prksQueryClient().getQueryData<ProjectDetail>(prksQueryKeys.projects.detail('RP-1'))).toMatchObject({
      title: 'Later style', revision: 5,
    })
    await flush()
    expect(reads()).toBe(before + 1)
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Later style')
  })

  it('keeps a newer title when an older acknowledgement arrives late', async () => {
    const { queue, el } = await openDetail(() => detail(6, 'Read later'))
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Read later')
    const edit = await (window.prksSync?.store as unknown as {
      saveProjectRecord(kind: string, projectId: string, id: string, changes: object, base: number): Promise<QueuedOperation>
    }).saveProjectRecord('project', 'RP-1', 'RP-1', { title: 'Sent earlier' }, 4)
    queue.acknowledge(edit, { project_id: 'RP-1', server_revision: 5 })
    expect(prksQueryClient().getQueryData<ProjectDetail>(prksQueryKeys.projects.detail('RP-1'))).toMatchObject({
      title: 'Read later', revision: 6,
    })
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Read later')
  })

  it('saves only the part of the look that the user changed', async () => {
    const { queue, el } = await openDetail(() => detail(4))
    el.querySelector<HTMLButtonElement>('[data-prks-role="project-look"]')!.click()
    const request = lookRequest.value!
    onTestFinished(() => { lookRequest.value = null })
    await expect(request.save({ color: 'blue', symbol: '' }, false)).resolves.toEqual({ reason: null })
    expect(queue.rows.map((row) => row.payload.fields)).toEqual([{ color: 'blue' }])
  })

  it('names no change for the operations a session finds in its queue', async () => {
    const queue = fakeQueue()
    const rename = (store: unknown, title: string) => (store as {
      saveProjectRecord(kind: string, projectId: string, id: string, changes: object, base: number): Promise<unknown>
    }).saveProjectRecord('project', 'RP-1', 'RP-1', { title }, 4)
    await rename(window.prksSync!.store, 'Left by the session before')
    const heard = vi.fn()
    const stop = projectRecords().onChange(heard)
    onTestFinished(stop)
    await flush()
    expect(heard.mock.calls.flatMap(([ids]) => ids)).toEqual([])
    expect(queue.rows).toHaveLength(1)

    await projectWrite((store) => rename(store, 'Typed now'))
    expect(heard.mock.calls.flatMap(([ids]) => ids)).toEqual(['RP-1'])
  })

  it('names the Project of a change made before the queue was first read', async () => {
    fakeQueue()
    const heard = vi.fn()
    const stop = projectRecords().onChange(heard)
    onTestFinished(stop)
    await projectWrite((store) => (store as unknown as {
      saveProjectRecord(kind: string, projectId: string, id: string, changes: object, base: number): Promise<unknown>
    }).saveProjectRecord('project', 'RP-1', 'RP-1', { title: 'Typed at once' }, 4))
    expect(heard.mock.calls.flatMap(([ids]) => ids)).toEqual(['RP-1'])
  })

  it('tells its listeners when a Project takes another title, here or in another place', async () => {
    let served = detail(4)
    const heard = vi.fn()
    const stop = projectRecords().onChange(heard)
    const title = () => readProjectTitle('RP-1')
    const { queue, el } = await openDetail(() => served)

    heard.mockClear()
    await editOverview(el, 'Later style')
    expect(heard).toHaveBeenCalled()
    await expect(title()).resolves.toBe('Later style')

    heard.mockClear()
    served = detail(6, 'Renamed elsewhere')
    queue.acknowledge(queue.last('SET_PROJECT_FIELDS'), { project_id: 'RP-1', server_revision: 5 })
    await flush()
    expect(heard).toHaveBeenCalled()
    await expect(title()).resolves.toBe('Renamed elsewhere')

    heard.mockClear()
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 404, body: { error: 'Research Project not found.' } }) })
    await refreshProjects()
    await flush()
    expect(heard).toHaveBeenCalled()
    await expect(title()).resolves.toBeNull()

    // A read that gives the title it gave before names no change.
    heard.mockClear()
    await refreshProjects()
    await flush()
    expect(heard).not.toHaveBeenCalled()
    stop()
  })

  it('gives each read of a Project its look, also when the title stays', async () => {
    let served = detail(4)
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served }) })
    fakeQueue()
    const looked = vi.fn()
    vi.stubGlobal('prksWorkspaceLookRecords', looked)
    presentProjectDetail({ owner: owner('project-detail'), host: host(), projectId: 'RP-1', generation: 1 })
    await flush()
    served = { ...detail(5), color: 'green', symbol: 'globe' }
    await refreshProjects()
    await flush()
    expect(looked).toHaveBeenLastCalledWith('#/projects/', [expect.objectContaining({ id: 'RP-1', color: 'green', symbol: 'globe' })])
  })

  it('gives each read of a Project its title, also the title it gave before a failed read', async () => {
    let served: Reply = { status: 500, body: { error: 'Unavailable.' } }
    const requests = fakeServer({ 'GET /api/projects/RP-1': () => served })
    fakeQueue()
    const changed = vi.fn()
    const titled = vi.fn()
    const records = projectRecords()
    const stops = [records.onChange(changed), records.onTitle(titled)]
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1', generation: 1 })
    await flush()
    expect(titled).not.toHaveBeenCalled()

    served = { status: 200, body: detail(4) }
    ;(el.querySelector('[data-prks-project-detail-view] button') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Late style')
    expect(titled).toHaveBeenLastCalledWith('RP-1', 'Late style')
    // A first read fills the copy: it is no change, and nothing else is read for it.
    expect(changed).not.toHaveBeenCalled()
    expect(requests.map((request) => request.key).filter((key) => !key.startsWith('GET /api/map-places'))).toEqual(['GET /api/projects/RP-1', 'GET /api/projects/RP-1'])

    served = { status: 500, body: { error: 'Unavailable.' } }
    await refreshProjects()
    await flush()
    titled.mockClear()
    served = { status: 200, body: detail(4) }
    await refreshProjects()
    await flush()
    expect(titled).toHaveBeenCalledWith('RP-1', 'Late style')
    expect(changed).not.toHaveBeenCalled()
    stops.forEach((stop) => stop())
  })

  it('names no Project for an acknowledgement of another family or a queue notice', async () => {
    const { queue } = await openDetail()
    const changed = vi.fn()
    const stop = projectRecords().onChange(changed)
    queue.emit({ acknowledged: { server_revision: 2 }, operation: 'MARK_WORK_OPENED', op: { operation: 'MARK_WORK_OPENED' } })
    queue.emit()
    await flush()
    expect(changed).not.toHaveBeenCalled()

    await (window.prksSync?.store as unknown as {
      saveProjectRecord(kind: string, projectId: string, id: string, changes: object, base: number): Promise<QueuedOperation>
    }).saveProjectRecord('project', 'RP-1', 'RP-1', { title: 'Sent' }, 4)
    queue.emit()
    await flush()
    expect(changed).toHaveBeenCalledWith(['RP-1'])
    stop()
  })

  it('reports a Project list it cannot read, with the Projects made on this device', async () => {
    let served: Reply = { status: 503, body: {} }
    fakeServer({ 'GET /api/projects': () => served })
    fakeQueue()
    await (window.prksSync?.store as unknown as { createProject(fields: object): Promise<unknown> }).createProject({
      title: 'Made offline',
    })
    const records = projectRecords()
    const failure = await records.list().catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(ProjectCatalogUnavailable)
    expect((failure as ProjectCatalogUnavailable).known.map((row) => row.title)).toEqual(['Made offline'])

    served = { status: 200, body: [] }
    expect((await records.list()).map((row) => row.title)).toEqual(['Made offline'])
  })

  it('reports a Project list when the waiting changes of this device cannot be read', async () => {
    const served = {
      id: 'RP-1', title: 'Served', purpose: '', state: 'active', color: '', symbol: '', revision: 1, question_count: 0,
      open_question_count: 0, open_problem_count: 0, link_count: 0, created_at: NOW, updated_at: NOW,
    }
    fakeServer({ 'GET /api/projects': () => ({ status: 200, body: [served] }) })
    fakeQueue()
    await (window.prksSync?.store as unknown as { createProject(fields: object): Promise<unknown> }).createProject({
      title: 'Made offline',
    })
    const read = window.prksProjectOperations
    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    const records = projectRecords()
    const failure = await records.list().catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(ProjectCatalogUnavailable)
    expect((failure as ProjectCatalogUnavailable).known.map((row) => row.title)).toEqual(['Served'])

    window.prksProjectOperations = read
    expect((await records.list()).map((row) => row.title)).toEqual(['Made offline', 'Served'])

    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    const later = await records.list().catch((err: unknown) => err)
    expect(later).toBeInstanceOf(ProjectCatalogUnavailable)
    expect((later as ProjectCatalogUnavailable).known.map((row) => row.title)).toEqual(['Served'])
    window.prksProjectOperations = read
  })

  it('tells a waiting reader when the waiting changes of this device can be read again', async () => {
    fakeServer({ 'GET /api/projects': () => ({ status: 200, body: [] }) })
    const queue = fakeQueue()
    await (window.prksSync?.store as unknown as { createProject(fields: object): Promise<unknown> }).createProject({
      title: 'Made offline',
    })
    const read = window.prksProjectOperations
    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    const records = projectRecords()
    const heard = vi.fn()
    const stop = records.onChange(heard)
    await flush()
    expect(await records.list().catch((err: unknown) => err)).toBeInstanceOf(ProjectCatalogUnavailable)
    expect(heard).not.toHaveBeenCalled()

    window.prksProjectOperations = read
    queue.emit({ acknowledged: { server_revision: 2 }, operation: 'MARK_WORK_OPENED', op: { operation: 'MARK_WORK_OPENED' } })
    await flush()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard).toHaveBeenCalledWith([])
    expect((await records.list()).map((row) => row.title)).toEqual(['Made offline'])

    window.prksProjectOperations = () => Promise.reject(new Error('storage'))
    queue.emit()
    await flush()
    window.prksProjectOperations = read
    queue.emit()
    await flush()
    expect(heard).toHaveBeenCalledTimes(2)
    stop()
  })

  it('gives the palette the list this device kept, with a Project made on this device', async () => {
    fakeServer({ 'GET /api/projects': () => ({ status: 503, body: {} }) })
    const queue = fakeQueue()
    window.prksOfflineReadEntity = async () => ({
      source: 'cache',
      value: [
        {
          id: 'RP-1', title: 'Kept on this device', purpose: '', state: 'active', color: '', symbol: '', revision: 1, question_count: 0,
          open_question_count: 0, open_problem_count: 0, link_count: 0, created_at: NOW, updated_at: NOW,
        },
      ],
    })
    await (window.prksSync?.store as unknown as { createProject(fields: object): Promise<unknown> }).createProject({
      title: 'Made offline',
    })
    const records = projectRecords()
    expect((await records.list()).map((row) => row.title)).toEqual(['Kept on this device', 'Made offline'])

    const heard = vi.fn()
    const stop = records.onChange(heard)
    queue.acknowledge(queue.last('CREATE_PROJECT'), { project_id: queue.last('CREATE_PROJECT').entity_id })
    await flush()
    expect(heard).toHaveBeenCalled()
    stop()
    delete window.prksOfflineReadEntity
  })

  it('edits on the revision it read when an acknowledgement skips a revision and the read fails', async () => {
    let fail = false
    const { queue, el } = await openDetail(() => {
      if (fail) throw new Error('PRKS does not answer')
      return detail(4)
    })
    const edit = await (window.prksSync?.store as unknown as {
      saveProjectRecord(kind: string, projectId: string, id: string, changes: object, base: number): Promise<QueuedOperation>
    }).saveProjectRecord('project', 'RP-1', 'RP-1', { purpose: 'Stated elsewhere too' }, 4)
    fail = true
    queue.acknowledge(edit, { project_id: 'RP-1', server_revision: 6, changed: false })
    expect(prksQueryClient().getQueryData<ProjectDetail>(prksQueryKeys.projects.detail('RP-1'))).toMatchObject({
      purpose: 'Stated elsewhere too', revision: 4,
    })
    await flush()
    await editOverview(el, 'Later style')
    expect(queue.last('SET_PROJECT_FIELDS')).toMatchObject({ base_revision: 4, payload: { fields: { title: 'Later style' } } })
  })

  it('adds a second unsent edit of a record to the first', async () => {
    const { queue, el } = await openDetail()
    await editOverview(el, 'Later style')
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(el.querySelector('[data-project-editor=overview] textarea'), 'Why the late works differ')
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()
    const edits = queue.rows.filter((row) => row.operation === 'SET_PROJECT_FIELDS')
    expect(edits).toHaveLength(1)
    expect(edits[0]).toMatchObject({ base_revision: 4 })
    expect(Object.keys(edits[0].payload.fields as object).sort()).toHaveLength(2)
  })

  it('moves an open draft onto a copy saved in another place and shows the value both changed', async () => {
    let served = detail(4)
    const { queue, el } = await openDetail(() => served)
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(el.querySelector('[data-project-editor=overview] [data-field=title]'), 'Mine')
    served = { ...detail(5, 'Theirs'), purpose: 'Their purpose' }
    await refreshProjects()
    await flush()
    const form = el.querySelector('[data-project-editor=overview]') as HTMLFormElement
    expect((form.querySelector('[data-field=title]') as HTMLInputElement).value).toBe('Mine')
    const comparison = form.querySelector('[data-prks-elsewhere=title]')!
    expect(comparison.textContent).toContain('Theirs')
    expect(comparison.querySelector('input[type=radio]:checked')?.closest('label')?.textContent).toContain('My draft')
    form.dispatchEvent(new Event('submit'))
    await flush()
    expect(queue.last('SET_PROJECT_FIELDS')).toMatchObject({ base_revision: 5, payload: { fields: { title: 'Mine' } } })
  })

  it('keeps the draft until Save, skips fields kept as saved and returns to the draft on input', async () => {
    let served = detail(4)
    const { queue, el, tab } = await openDetail(() => served)
    el.querySelector<HTMLButtonElement>('#prks-project-overview-edit')!.click()
    await flush()
    const form = el.querySelector<HTMLFormElement>('[data-project-editor=overview]')!
    const title = form.querySelector<HTMLInputElement>('[data-field=title]')!
    const purpose = form.querySelector<HTMLTextAreaElement>('[data-field=purpose]')!
    type(title, '')
    type(purpose, 'Mine')
    served = { ...detail(5, 'Other title'), purpose: '' }
    await refreshProjects()
    await flush()
    const titleChoice = form.querySelector<HTMLInputElement>('[data-prks-elsewhere=title] input[value=saved]')!
    const purposeChoice = form.querySelector<HTMLInputElement>('[data-prks-elsewhere=purpose] input[value=saved]')!
    expect(form.textContent).toContain('Cleared in another place')
    titleChoice.click()
    purposeChoice.click()
    await flush()
    expect(title.required).toBe(false)
    expect(purpose.value).toBe('Mine')
    expect(queue.rows).toEqual([])
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
    type(purpose, 'Revised purpose')
    await flush()
    expect(titleChoice.checked).toBe(true)
    expect(purposeChoice.checked).toBe(false)
    form.dispatchEvent(new Event('submit'))
    await flush()
    const edit = queue.last('SET_PROJECT_FIELDS')
    expect(edit.base_revision).toBe(5)
    expect(edit.payload.fields).toEqual({ purpose: 'Revised purpose' })
  })

  it('shows the complete saved link note on request and never sends its preview', async () => {
    let served = detail(4)
    const { el, queue } = await openDetail(() => served)
    const link = el.querySelector<HTMLElement>('[data-prks-project-link="RL-1"]')!
    link.querySelector<HTMLButtonElement>('.prks-project-link__actions button')!.click()
    await flush()
    const form = link.querySelector('form')!
    type(form.querySelector('textarea'), 'My comment')
    type(form.querySelector('[id$="-locator"]'), 'p. 16')
    const note = 'Saved text\n'.repeat(50) + '<img>'
    served = { ...detail(5), links: [{ ...served.links[0], revision: 1, note }] }
    await refreshProjects()
    await flush()
    const review = form.querySelector<HTMLElement>('[data-prks-elsewhere=note]')!
    const expand = review.querySelector<HTMLButtonElement>('[aria-expanded=false]')!
    expect(review.textContent).not.toContain('<img>')
    expand.click()
    await flush()
    expect(review.textContent).toContain(note)
    expect(review.querySelector('img')).toBeNull()
    review.querySelector<HTMLInputElement>('input[value=saved]')!.click()
    await flush()
    form.dispatchEvent(new Event('submit'))
    await flush()
    expect(queue.last('SET_PROJECT_LINK_FIELDS').payload.fields).toEqual({ locator: 'p. 16' })
  })

  it('adds, moves and deletes questions in the queue, in the order the page shows', async () => {
    const two = () => {
      const base = detail(4)
      base.questions.push({ ...base.questions[0], id: 'RQ-3', statement: 'What is a fragment?', order_index: 3 })
      return base
    }
    const { queue, el } = await openDetail(two)
    const statements = () =>
      [...el.querySelectorAll('[data-prks-project-question] .prks-project-question__statement')].map((node) => node.textContent)
    expect(statements()).toEqual(['What is late style?', 'What is a fragment?', 'No study of the sketches'])

    window.prksPromptTextDialog = vi.fn(async () => ' Who decides? ')
    ;(el.querySelector('#prks-project-add-question') as HTMLButtonElement).click()
    await flush()
    const added = queue.last('CREATE_PROJECT_QUESTION')
    expect(added.payload).toMatchObject({ project_id: 'RP-1', statement: 'Who decides?', kind: 'question', parent_question_id: null })
    expect(statements()).toEqual(['What is late style?', 'What is a fragment?', 'Who decides?', 'No study of the sketches'])

    const order = el.querySelector<HTMLButtonElement>('[data-order-questions="question"]')!
    expect(el.querySelector('[aria-label="Move up"]')).toBeNull()
    order.click()
    await flush()
    expect(order.title).toBe('Finish reordering')
    const up = el.querySelector('[data-prks-project-question="RQ-3"] [aria-label="Move up"]') as HTMLButtonElement
    up.focus()
    up.click()
    // A busy button is disabled, and a browser then moves focus to the page.
    up.blur()
    await flush()
    expect(queue.last('MOVE_PROJECT_QUESTION')).toMatchObject({
      entity_id: 'RQ-3', payload: { project_id: 'RP-1', after_question_id: null, kind: 'question' },
    })
    expect(statements()).toEqual(['What is a fragment?', 'What is late style?', 'Who decides?', 'No study of the sketches'])
    // The first question cannot move up, so focus takes its other arrow.
    expect(document.activeElement).toBe(el.querySelector('[data-prks-project-question="RQ-3"] [aria-label="Move down"]'))

    order.click()
    await flush()
    expect(el.querySelector('[aria-label="Move up"]')).toBeNull()
    expect(el.querySelector('[data-prks-role="project-question-add-sub"]')).not.toBeNull()

    window.prksConfirmDestructive = vi.fn(async () => true)
    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-question-delete"]') as HTMLButtonElement).click()
    await flush()
    expect(queue.last('DELETE_PROJECT_QUESTION')).toMatchObject({ entity_id: 'RQ-2', payload: { project_id: 'RP-1' } })
    expect(statements()).toEqual(['What is a fragment?', 'What is late style?', 'Who decides?'])
    // The link under the deleted open problem goes with it.
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
  })

  it('cancels a question this device never sent instead of queueing its delete', async () => {
    const { queue, el } = await openDetail()
    window.prksPromptTextDialog = vi.fn(async () => 'Draft question')
    ;(el.querySelector('#prks-project-add-question') as HTMLButtonElement).click()
    await flush()
    const id = queue.last('CREATE_PROJECT_QUESTION').entity_id
    window.prksConfirmDestructive = vi.fn(async () => true)
    ;(el.querySelector(`[data-prks-project-question="${id}"] [data-prks-role="project-question-delete"]`) as HTMLButtonElement).click()
    await flush()
    expect(queue.rows).toEqual([])
    expect(el.querySelector(`[data-prks-project-question="${id}"]`)).toBeNull()
  })

  it('does not keep drafts under a question this page deleted', async () => {
    const { el, tab } = await openDetail()
    const node = el.querySelector('[data-prks-project-question="RQ-2"]') as HTMLElement
    ;(node.querySelector('[data-prks-project-link="RL-1"] .prks-project-link__actions button') as HTMLButtonElement).click()
    await flush()
    type(node.querySelector('[data-prks-project-link="RL-1"] form textarea'), 'Unsaved.')
    await expect(assessProjectDraftLeave(tab)).resolves.toMatchObject({ status: 'rejected-unsaved-edit' })
    window.prksConfirmDestructive = vi.fn(async () => true)
    ;(node.querySelector('[data-prks-role="project-question-delete"]') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-project-question="RQ-2"]')).toBeNull()
    expect(el.querySelector('[data-prks-project-stranded]')).toBeNull()
    await expect(assessProjectDraftLeave(tab)).resolves.not.toMatchObject({ status: 'rejected-unsaved-edit' })
  })

  it('links a picked record as supporting evidence, shows it with its label, and removes it', async () => {
    const { queue, el } = await openDetail()
    window.prksOfflineWorksBrowseFetch = vi.fn(async () => ({ value: [{ id: 'W-2', title: 'Doktor Faustus' }] }))
    vi.stubGlobal('openModal', vi.fn())
    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-add-supporting"]') as HTMLButtonElement).click()
    await flush()
    expect(window.openModal).toHaveBeenCalledWith(LINK_RECORDS_MODAL, expect.anything())
    expect(await linkFromWindow('W-2')).toBeNull()
    const link = queue.last('CREATE_PROJECT_LINK')
    expect(link.payload).toMatchObject({
      project_id: 'RP-1', question_id: 'RQ-2', role: 'supports', target: { type: 'work', id: 'W-2' },
    })
    expect(link.local_context).toEqual({ label: 'Doktor Faustus' })
    expect(el.querySelector('[data-prks-evidence="supports"]')?.textContent).toContain('Doktor Faustus')

    queue.acknowledge(link, { link_id: link.entity_id, project_id: 'RP-1', stored_link_id: link.entity_id })
    await flush()
    expect(queue.rows).toEqual([])
  })

  it.each([false, true])('links a passage with its quote and page (only pending captures available: %s)', async (pending) => {
    const { queue, el } = await openDetail()
    window.prksOfflineWorksBrowseFetch = vi.fn(async () => ({ value: [{ id: 'W-2', title: 'Doktor Faustus' }] }))
    const passage = {
      id: 'PS-1', work_id: 'W-2', asset_id: 'AS-1', source_state: 'current', page_index_start: 4, page_index_end: 4,
      page_label_start: '3', page_label_end: '3', quote: 'the devil speaks', capture_method: 'pdf_text', title: 'Coda',
      revision: 0,
    }
    window.prksReadWorkPassages = vi.fn(async () => pending ? null : { value: [passage] })
    window.prksEffectiveWorkPassages = (rows) => pending ? [{ ...passage, pending: true }] : rows
    vi.stubGlobal('openModal', vi.fn())
    ;(el.querySelector('[data-prks-project-question="RQ-2"] [data-prks-role="project-add-supporting"]') as HTMLButtonElement).click()
    await flush()
    expect(window.prksReadWorkPassages).not.toHaveBeenCalled()
    const request = linkRequest.value!
    const { items, unread } = await request.passages(request.items.find(({ id }) => id === 'W-2')!)
    expect(unread).toBe(pending)
    expect(items[0]).toMatchObject({ label: 'Coda', detail: 'the devil speaks', kind: 'Page 3 (PDF 5)' })
    expect(await request.link(items[0])).toBeNull()
    await flush()
    const link = queue.last('CREATE_PROJECT_LINK')
    expect(link.payload).toMatchObject({ role: 'supports', target: { type: 'passage', id: 'PS-1' } })
    expect(link.local_context).toEqual({
      label: 'Coda',
      passage: {
        title: 'Coda', quote: 'the devil speaks', work_id: 'W-2', work_title: 'Doktor Faustus', asset_id: 'AS-1', asset_primary: false,
        asset_state: 'active', source_sha256: null, source_state: 'current',
        page_index_start: 4, page_index_end: 4, page_label_start: '3', page_label_end: '3', chapter: null,
      },
    })
    const row = el.querySelector('[data-prks-evidence="supports"]')
    expect(row?.textContent).toContain('the devil speaks')
    expect(row?.textContent).toContain('Doktor Faustus')
    expect(row?.textContent).toContain('Page 3 (PDF 5)')
    expect(row?.querySelector('[data-prks-role="copy-quote"]')?.getAttribute('aria-label')).toBe('Copy quote from Coda')
    delete window.prksReadWorkPassages
    delete window.prksEffectiveWorkPassages
  })

  it('marks what is linked with the same role, and answers why a record was not linked', async () => {
    const { queue, el } = await openDetail()
    window.prksOfflineWorksBrowseFetch = vi.fn(async () => ({ value: [{ id: 'W-2', title: 'Doktor Faustus' }] }))
    vi.stubGlobal('openModal', vi.fn())
    const question = '[data-prks-project-question="RQ-2"] '
    ;(el.querySelector(question + '[data-prks-role="project-add-supporting"]') as HTMLButtonElement).click()
    await flush()
    expect([...linkRequest.value!.linked()]).not.toContain('work:W-2')
    await linkFromWindow('W-2')
    expect([...linkRequest.value!.linked()]).toContain('work:W-2')
    ;(el.querySelector(question + '[data-prks-role="project-add-contrary"]') as HTMLButtonElement).click()
    await flush()
    expect([...linkRequest.value!.linked()]).not.toContain('work:W-2')
    queue.rows.length = 0
    vi.stubGlobal('prksSync', undefined)
    expect(await linkFromWindow('W-2')).toBeTruthy()
  })

  it('lists a refused edit with its text, applies it on the current revision, and discards it on request', async () => {
    const { queue, el } = await openDetail()
    await editOverview(el, 'Later style')
    const edit = queue.last('SET_PROJECT_FIELDS')
    window.prksRefusedChange = () => ({ what: 'Edit Research Project: Title', why: 'Changed in another place: Title.' })
    queue.refuse(edit, { code: 'REVISION_CONFLICT', current_revision: 6, fields: ['title'] })
    await flush()
    // A refused edit is no part of what the page shows.
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Late style')
    const panel = el.querySelector('[data-prks-project-refused]') as HTMLElement
    expect(panel.textContent).toContain('Changed in another place: Title.')
    expect(panel.textContent).toContain('Later style')

    ;(panel.querySelector('[data-prks-role="project-refused-apply"]') as HTMLButtonElement).click()
    await flush()
    expect(queue.rows).toHaveLength(1)
    expect(queue.last('SET_PROJECT_FIELDS')).toMatchObject({ base_revision: 6, payload: { fields: { title: 'Later style' } } })
    expect(el.querySelector('[data-prks-project-refused]')).toBeNull()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Later style')

    queue.refuse(queue.last('SET_PROJECT_FIELDS'), { code: 'ENTITY_NOT_FOUND' })
    await flush()
    const again = el.querySelector('[data-prks-project-refused]') as HTMLElement
    expect(again.querySelector('[data-prks-role="project-refused-apply"]')).toBeNull()
    window.prksConfirmDestructive = vi.fn(async () => true)
    // A discard the cache owner refuses keeps the refused change queued.
    queue.discardOperation.mockImplementationOnce(() => {
      throw new Error('refused')
    })
    ;(again.querySelector('[data-prks-role="project-refused-discard"]') as HTMLButtonElement).click()
    await flush()
    expect(queue.rows).toHaveLength(1)
    expect(el.querySelector('[data-prks-project-refused]')).not.toBeNull()
    expect(el.querySelector('[data-prks-project-refused] .prks-inline-message--error[role="status"]')?.textContent?.trim())
      .toBeTruthy()
    ;(el.querySelector('[data-prks-role="project-refused-discard"]') as HTMLButtonElement).click()
    await flush()
    expect(window.prksConfirmDestructive).toHaveBeenCalled()
    expect(queue.discardOperation).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'SET_PROJECT_FIELDS' }))
    expect(queue.rows).toEqual([])
    expect(el.querySelector('[data-prks-project-refused]')).toBeNull()
  })

  it('deletes a Project in the queue, hides it and goes back to the list', async () => {
    const { queue, el } = await openDetail()
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.prksNavigate = vi.fn()
    ;(el.querySelector('#prks-project-delete') as HTMLButtonElement).click()
    await flush()
    expect(queue.last('DELETE_PROJECT')).toMatchObject({ entity_id: 'RP-1', local_context: { label: 'Late style' } })
    expect(window.prksNavigate).toHaveBeenCalledWith('#/projects', { tabId: 'tab-1', replace: true })
  })

  it('shows what the store refused to queue beside the editor', async () => {
    const { queue, el } = await openDetail()
    await editOverview(el, 'Later style')
    queue.last('SET_PROJECT_FIELDS').attempt_count = 1
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(el.querySelector('[data-project-editor=overview] [data-field=title]'), 'Latest style')
    ;(el.querySelector('[data-project-editor=overview]') as HTMLFormElement).dispatchEvent(new Event('submit'))
    await flush()
    expect(el.querySelector('[data-project-editor=overview]')?.textContent).toContain('This record is syncing or needs resolution.')
  })

  it.each(['section', 'card'] as const)('groups references by project and keeps exact %s destinations', async variant => {
    const row = {
      project_id: 'RP-1', project_title: 'Quartets', project_state: 'active', role: 'supports',
      question_id: 'RQ-1', question_kind: 'question', question_statement: 'First sketch?', link_id: 'RL-1',
    }
    fakeServer({ 'GET /api/projects/references': () => ({ status: 200, body: [
      row, { ...row, link_id: 'RL-2', project_id: 'RP-2', project_title: 'Other' },
      { ...row, link_id: 'RL-3', question_id: null, question_kind: null, question_statement: null, role: 'related' },
    ] }) })
    fakeQueue()
    const wrapper = mount(ProjectReferencesSection, { props: { variant, targetType: 'person', targetId: 'P-1' } })
    onTestFinished(() => wrapper.unmount())
    await flush()
    expect(wrapper.findAll('.reference-project').map(item => item.attributes('href'))).toEqual(['#/projects/RP-1', '#/projects/RP-2'])
    const rows = wrapper.findAll('[data-prks-role="project-reference"]')
    expect(rows.map(item => item.attributes('href'))).toEqual([
      '#/projects/RP-1?link=RL-1', '#/projects/RP-1?link=RL-3', '#/projects/RP-2?link=RL-2',
    ])
    expect(rows[0].text()).toContain('First sketch?')
    expect(rows[1].text()).toContain('Linked records')
  })

  it.each([
    ['link', 'RL-1'], ['question', 'RQ-2'],
  ] as const)('focuses a deep-linked %s only in its own pane and only on arrival', async (kind, id) => {
    const { el } = await openDetail()
    const other = host()
    const tab = { ...owner('project-detail'), tabId: 'tab-2' }
    presentProjectDetail({ owner: tab, host: other, projectId: 'RP-1', destination: { kind, id }, generation: 1 })
    await flush()
    const target = other.querySelector('[data-prks-project-' + kind + '="' + id + '"]')!
    expect(document.activeElement).toBe(target)
    expect(el.querySelector('[data-project-arrival]')).toBeNull()
    const edit = other.querySelector<HTMLButtonElement>('#prks-project-overview-edit')!
    edit.focus()
    await refreshProjects()
    await flush()
    expect(document.activeElement).toBe(edit)
  })

  it('leaves keyboard focus in the active pane when a background project loads', async () => {
    vi.stubGlobal('prksTabContextIsFocused', () => false)
    const { el } = await openDetail()
    const edit = el.querySelector<HTMLButtonElement>('#prks-project-overview-edit')!
    edit.focus()
    const other = host()
    presentProjectDetail({ owner: { ...owner('project-detail'), tabId: 'tab-2' }, host: other, projectId: 'RP-1',
      destination: { kind: 'question', id: 'RQ-1' }, generation: 1 })
    await flush()
    expect(other.querySelector('[data-prks-project-question="RQ-1"]')).not.toBeNull()
    expect(document.activeElement).toBe(edit)
  })

  it('keeps a stale reference on its own project without focusing a different link', async () => {
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail() }) })
    fakeQueue()
    const el = host()
    presentProjectDetail({ owner: owner('project-detail'), host: el, projectId: 'RP-1',
      destination: { kind: 'link', id: 'RL-gone' }, generation: 1 })
    const status = el.querySelector('[data-prks-project-arrival-status]')
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.textContent).toBe('')
    await flush()
    expect(el.querySelector('[data-prks-project-arrival-status]')).toBe(status)
    expect(status?.textContent).toBe('This reference is no longer in the project.')
    expect(el.textContent).toContain('This reference is no longer in the project.')
    expect(el.querySelector('[data-project-arrival]')).toBeNull()
    expect(el.querySelector('[data-prks-project-link]')).not.toBeNull()
  })

  it('lists the Projects that reference a record with the links this device has queued', async () => {
    let served: Reply = {
      status: 200,
      body: [{
        link_id: 'RL-1', role: 'supports', question_id: 'RQ-1', question_statement: 'What is late style?',
        question_kind: 'question', project_id: 'RP-1', project_title: 'Late style', project_state: 'active',
      }],
    }
    fakeServer({
      'GET /api/projects/references': () => served,
      'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }),
    })
    const queue = fakeQueue()
    const wrapper = mount(ProjectReferencesSection, { props: { targetType: 'work', targetId: 'W-1' } })
    onTestFinished(() => wrapper.unmount())
    await flush()
    const rows = () => wrapper.findAll('[data-prks-role="project-reference"]').map((row) => row.text())
    expect(rows()).toHaveLength(1)

    await prksQueryClient().fetchQuery({
      queryKey: prksQueryKeys.projects.detail('RP-1'),
      queryFn: () => detail(4) as ProjectDetail,
    })
    const store = window.prksSync!.store as unknown as {
      createProjectLink(projectId: string, link: object, context: object): Promise<unknown>
      deleteProjectRecord(kind: string, projectId: string, id: string, label: string): Promise<unknown>
    }
    await store.createProjectLink('RP-1', { target: { type: 'work', id: 'W-1' }, question_id: 'RQ-2', role: 'contrary' }, { label: 'Beethoven' })
    await refreshProjectOperations()
    await flush()
    expect(rows()).toHaveLength(2)
    expect(rows()[1]).toContain('No study of the sketches')

    await store.deleteProjectRecord('link', 'RP-1', 'RL-1', 'Beethoven')
    await refreshProjectOperations()
    await flush()
    expect(rows()).toHaveLength(1)
    expect(queue.rows).toHaveLength(2)

    served = { status: 500, body: { error: 'Internal error.' } }
    await refreshProjects()
    await flush()
    // A failed read shows no server rows; the queued link still shows.
    expect(rows()).toHaveLength(1)
  })

  it('hides a reference under a subquestion once the deletion of its parent is queued', async () => {
    const flat = detail(4)
    const nested = { ...flat, questions: [flat.questions[0], { ...flat.questions[1], parent_question_id: 'RQ-1' }] }
    fakeServer({
      'GET /api/projects/references': () => ({
        status: 200,
        body: [{
          link_id: 'RL-1', role: 'contrary', question_id: 'RQ-2', question_statement: 'No study of the sketches',
          question_kind: 'open_problem', project_id: 'RP-1', project_title: 'Late style', project_state: 'active',
        }],
      }),
      'GET /api/projects/RP-1': () => ({ status: 200, body: nested }),
    })
    fakeQueue()
    const wrapper = mount(ProjectReferencesSection, { props: { targetType: 'work', targetId: 'W-1' } })
    onTestFinished(() => wrapper.unmount())
    await flush()
    const rows = () => wrapper.findAll('[data-prks-role="project-reference"]')
    expect(rows()).toHaveLength(1)
    await prksQueryClient().fetchQuery({
      queryKey: prksQueryKeys.projects.detail('RP-1'),
      queryFn: () => nested as ProjectDetail,
    })
    const store = window.prksSync!.store as unknown as {
      deleteProjectRecord(kind: string, projectId: string, id: string, label: string): Promise<unknown>
    }
    await store.deleteProjectRecord('question', 'RP-1', 'RQ-1', 'What is late style?')
    await refreshProjectOperations()
    await flush()
    expect(rows()).toHaveLength(0)
  })
})
