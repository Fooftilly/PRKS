import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetPrksQueryClientForTests } from '../../query/client'
import { addPassageToProject, addWorkToProject } from './add-to-project'
import { ProjectCatalogUnavailable, type ProjectRecords } from './records'
import { NOW, detail, fakeServer, flush } from './test-support/page'
import { fakeQueue } from './test-support/queue'

const CAPTURE = {
  work_id: 'W-1', asset_id: 'AS-1', base_document_version: 'doc-1', page_index_start: 4, page_index_end: 4,
  quote: 'the  quoted text', prefix: '', suffix: '', title: '', geometry: [], capture_method: 'pdf_text',
  page_label_start: '3', page_label_end: '3',
}

function summary(id: string, title: string) {
  return { id, title, purpose: '', state: 'active', color: '', symbol: '', revision: 0, question_count: 0, link_count: 0, created_at: NOW, updated_at: NOW }
}

function records(list: () => Promise<unknown[]>): ProjectRecords {
  return { list: list as ProjectRecords['list'], onChange: () => () => {}, onTitle: () => () => {} }
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetPrksQueryClientForTests()
  delete window.prksOpenResearchPicker
  delete window.prksSync
})

describe('Add to Project from the reader', () => {
  it('queues the capture and a link of the chosen Project to it in one write', async () => {
    const queue = fakeQueue()
    const titles: string[] = []
    window.prksOpenResearchPicker = vi.fn((options) => {
      titles.push(options.title)
      expect(options.items().map((item: { id: string; label: string }) => [item.id, item.label]))
        .toEqual([['RP-1', 'Late style'], ['RP-2', 'Exile']])
      options.onPick('RP-2', 'project')
    })
    const answer = await addPassageToProject(CAPTURE, 'Prisms', records(async () => [summary('RP-1', 'Late style'), summary('RP-2', 'Exile')]))
    expect(answer).toBe('linked')
    expect(titles).toEqual(['Add the Passage to a Research Project'])
    expect(queue.rows.map((row) => row.operation)).toEqual(['CREATE_PASSAGE', 'CREATE_PROJECT_LINK'])
    const capture = queue.last('CREATE_PASSAGE')
    expect(capture.payload).toMatchObject({ quote: 'the  quoted text', asset_id: 'AS-1' })
    const link = queue.last('CREATE_PROJECT_LINK')
    expect(link.payload).toMatchObject({ project_id: 'RP-2', question_id: null, role: 'related', target: { type: 'passage', id: capture.entity_id } })
    expect(link.local_context).toEqual({
      label: 'the quoted text',
      passage: {
        title: '', quote: 'the  quoted text', work_id: 'W-1', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: false, asset_state: 'active',
        source_sha256: null, source_state: 'current', page_index_start: 4, page_index_end: 4,
        page_label_start: '3', page_label_end: '3', chapter: null,
      },
    })
  })

  it('offers questions inline and queues the chosen role with the capture', async () => {
    const queue = fakeQueue()
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: detail(4) }) })
    const host = document.createElement('div')
    let dispose: (() => void) | undefined
    window.prksOpenResearchPicker = vi.fn((options) => {
      dispose = options.mountChoices?.(host, 'RP-1', 'project', () => options.onClose?.())
    })
    const pending = addPassageToProject(CAPTURE, 'Prisms', records(async () => [summary('RP-1', 'Late style')]))
    await flush()
    host.querySelector('button')!.click()
    await flush()
    expect(queue.rows).toHaveLength(0)
    const first = host.querySelector('.choice-row')!
    expect(first.textContent).toContain('What is late style?')
    const actions = first.querySelector('[role="group"]')!
    expect(actions.getAttribute('aria-label')).toBe('What is late style?')
    const buttons = [...actions.querySelectorAll('button')]
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['Related', 'Supports', 'Contrary', 'Answer'])
    buttons[1].click()
    dispose?.()
    await expect(pending).resolves.toBe('linked')
    expect(queue.last('CREATE_PROJECT_LINK').payload).toMatchObject({ project_id: 'RP-1', question_id: 'RQ-1', role: 'supports' })
  })

  it('saves nothing when no Project is chosen', async () => {
    const queue = fakeQueue()
    window.prksOpenResearchPicker = vi.fn((options) => options.onClose())
    expect(await addPassageToProject(CAPTURE, 'Prisms', records(async () => [summary('RP-1', 'Late style')]))).toBe('cancelled')
    expect(queue.rows).toHaveLength(0)
  })

  it('offers the Projects made on this device when the list cannot be read', async () => {
    fakeQueue()
    let offered: string[] = []
    window.prksOpenResearchPicker = vi.fn((options) => {
      offered = options.items().map((item: { id: string }) => item.id)
      options.onClose()
    })
    const unavailable = records(async () => { throw new ProjectCatalogUnavailable([summary('RP-9', 'Offline idea')] as never) })
    expect(await addPassageToProject(CAPTURE, 'Prisms', unavailable)).toBe('cancelled')
    expect(offered).toEqual(['RP-9'])
    expect(await addPassageToProject(CAPTURE, 'Prisms', records(async () => []))).toBe('none')
  })

  it('does not say there is no Project when the list could not be read', async () => {
    const queue = fakeQueue()
    window.prksOpenResearchPicker = vi.fn()
    const unread = records(async () => { throw new ProjectCatalogUnavailable([]) })
    expect(await addPassageToProject(CAPTURE, 'Prisms', unread)).toBe('unavailable')
    expect(window.prksOpenResearchPicker).not.toHaveBeenCalled()
    expect(queue.rows).toHaveLength(0)
  })

  it('opens no picker when the reader left during the Project read', async () => {
    const queue = fakeQueue()
    window.prksOpenResearchPicker = vi.fn()
    let shown = true
    const answer = await addPassageToProject(CAPTURE, 'Prisms', records(async () => {
      shown = false
      return [summary('RP-1', 'Late style')]
    }), () => shown)
    expect(answer).toBe('cancelled')
    expect(window.prksOpenResearchPicker).not.toHaveBeenCalled()
    expect(queue.rows).toHaveLength(0)
  })

  it('saves nothing when the reader left while the picker was open', async () => {
    const queue = fakeQueue()
    let shown = true
    window.prksOpenResearchPicker = vi.fn((options) => {
      shown = false
      options.onPick('RP-1', 'project')
    })
    const answer = await addPassageToProject(CAPTURE, 'Prisms', records(async () => [summary('RP-1', 'Late style')]), () => shown)
    expect(answer).toBe('cancelled')
    expect(queue.rows).toHaveLength(0)
  })
})

describe('Add to a project from the menu of a file', () => {
  it('queues one link and says when the Project already has it', async () => {
    const queue = fakeQueue()
    const held = detail(4)
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: held }) })
    window.prksOpenResearchPicker = vi.fn((options) => options.onPick('RP-1', 'project'))
    const list = records(async () => [summary('RP-1', 'Late style')])
    expect(await addWorkToProject({ id: 'W-7', title: 'Prisms' }, list)).toMatchObject({
      project: 'Late style', steps: [{ kind: 'link', id: 'RL-NEW-1', part: 'RP-1', before: false, after: true, context: 'Prisms' }],
    })
    expect(queue.last('CREATE_PROJECT_LINK')).toMatchObject({
      payload: { project_id: 'RP-1', question_id: null, role: 'related', target: { type: 'work', id: 'W-7' } },
      local_context: { label: 'Prisms' },
    })
    expect(await addWorkToProject({ id: 'W-7', title: 'Prisms' }, list)).toEqual({ project: 'Late style', steps: [] })
    expect(queue.rows).toHaveLength(1)
    const opened = vi.fn()
    window.prksOpenResearchPicker = opened
    expect(await addWorkToProject({ id: 'W-7', title: 'Prisms' }, list, () => false)).toBe('cancelled')
    expect(opened).not.toHaveBeenCalled()
  })
})
