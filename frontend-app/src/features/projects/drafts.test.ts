import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDLE_WRITE_MS } from '../../lifecycle/editor-recovery/schema'
import { TEST_NAMES, createFakeBrowser } from '../../lifecycle/editor-recovery/test-support/fake-env'
import { createFakeIdb, settle } from '../../lifecycle/editor-recovery/test-support/fake-idb'
import { prksQueryClient, resetPrksQueryClientForTests } from '../../query/client'
import { dismissRouteSurface, resetRouteSurfaceForTests } from '../../route-surface/lifecycle'
import { memoryStorage, startRecoveryPage, type RecoveryPage } from '../work/test-support/work-note-harness'
import { parseDraftText, projectDrafts } from './drafts'
import { projectServerRead, refreshProjectOperations, refreshProjects } from './records'
import { presentProjectDetail } from './session'
import { detail, fakeServer, flush, host, owner } from './test-support/page'
import { fakeQueue } from './test-support/queue'

const browser = createFakeBrowser()
let idb = createFakeIdb()
let session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
let local = memoryStorage()
let page: RecoveryPage | null = null
let pages = 0

function startPage(epoch?: string): void {
  page = startRecoveryPage({ browser, name: 'page-' + ++pages, idb, session, local, withoutLocks: false, epoch })
}

/**
 * The page went without leaving its routes: a reload, a closed tab or a crash.
 * Its views are not unmounted, as a real unload unmounts none.
 */
function endPage(): void {
  page!.window.dispatchEvent(new Event('pagehide'))
  page!.rt.dispose()
  page!.locks.releaseAll()
  document.body.innerHTML = ''
  resetPrksQueryClientForTests()
}

async function stored(): Promise<{ record: unknown; changes: unknown }[]> {
  // A writer waits for a pause in the typing before it writes.
  await new Promise((resolve) => setTimeout(resolve, IDLE_WRITE_MS + 50))
  await settle()
  const records = (await page!.rt.store.listByEntity('project-record', 'RP-1')).filter((r) => r.status === 'active')
  const bodies = await Promise.all(records.map((r) => page!.rt.store.getBody(r.draftId)))
  return bodies.flatMap((row) => {
    const text = row ? parseDraftText(row.body) : null
    return text ? [{ record: text.record, changes: text.changes }] : []
  })
}

beforeEach(() => {
  idb = createFakeIdb()
  session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
  local = memoryStorage()
  startPage()
})

afterEach(() => {
  page!.rt.dispose()
  page!.locks.releaseAll()
  resetRouteSurfaceForTests()
  resetPrksQueryClientForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksSync
  delete window.prksConfirmDestructive
  delete window.prksOfflineReadEntity
  delete (window as unknown as Record<string, unknown>).prksEditorRecovery
})

async function openDetail(served: () => unknown = () => detail(4), queued?: (queue: ReturnType<typeof fakeQueue>) => void) {
  fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 200, body: served() }) })
  const queue = fakeQueue()
  queued?.(queue)
  const tab = { ...owner('project-detail'), tabId: 'tab-' + pages }
  const el = host()
  presentProjectDetail({ owner: tab, host: el, projectId: 'RP-1', generation: 1 })
  await flush()
  return { queue, el, tab }
}

/** The recovered draft, once the page has asked which earlier pages are gone. */
async function recoveredDraft(el: HTMLElement): Promise<Element> {
  for (let i = 0; i < 100; i += 1) {
    const draft = el.querySelector('[data-prks-recovered-draft]')
    if (draft) return draft
    await new Promise((resolve) => setTimeout(resolve, 10))
    await flush()
  }
  throw new Error('no recovered draft was listed')
}

function type(input: Element | null, value: string): void {
  const field = input as HTMLInputElement | HTMLTextAreaElement
  field.value = value
  field.dispatchEvent(new Event('input'))
}

async function typePurpose(el: HTMLElement, text: string): Promise<void> {
  ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
  await flush()
  type(el.querySelector('[data-project-editor=overview] [data-field=purpose]'), text)
  await flush()
  await settle()
}

function submit(el: HTMLElement, editor: string): void {
  ;(el.querySelector(`[data-project-editor=${editor}]`) as HTMLFormElement).dispatchEvent(new Event('submit'))
}

describe('Research Project editor drafts', () => {
  it('keeps typed text across a page that went, and opens the editor on it again', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Read the sketches first')
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Read the sketches first' } }])
    endPage()

    startPage()
    const { el, queue } = await openDetail()
    const draft = await recoveredDraft(el)
    expect(draft.textContent).toContain('Read the sketches first')
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()

    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    const purpose = el.querySelector('[data-project-editor=overview] [data-field=purpose]') as HTMLTextAreaElement
    expect(purpose.value).toBe('Read the sketches first')
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()

    submit(el, 'overview')
    await flush()
    await settle()
    expect(queue.last('SET_PROJECT_FIELDS')).toMatchObject({
      base_revision: 4, payload: { fields: { purpose: 'Read the sketches first' } },
    })
    expect(await stored()).toEqual([])
  })

  it('lets the draft go when the editor saves or the page is left', async () => {
    const { el, queue, tab } = await openDetail()
    await typePurpose(el, 'Saved text')
    submit(el, 'overview')
    await flush()
    await settle()
    expect(queue.last('SET_PROJECT_FIELDS')).toBeTruthy()
    expect(await stored()).toEqual([])

    await typePurpose(el, 'Left text')
    expect(await stored()).toHaveLength(1)
    dismissRouteSurface(tab)
    await flush()
    await settle()
    expect(await stored()).toEqual([])
  })

  it('drops a draft whose text the Project already holds', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Reached the queue')
    endPage()

    startPage()
    const base = detail(5)
    const { el } = await openDetail(() => ({ ...base, purpose: 'Reached the queue' }))
    await vi.waitFor(async () => expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toEqual([]))
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()
  })

  it('drops a draft whose title the Project holds as words', async () => {
    const first = await openDetail()
    ;(first.el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(first.el.querySelector('[data-project-editor=overview] [data-field=title]'), '  Late   style ')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el } = await openDetail(() => detail(5, 'Late style'))
    await vi.waitFor(async () => expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toEqual([]))
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()
  })

  it('compares a typed title as the durable queue stores it', async () => {
    // U+FEFF is no space to the server; U+0085 is one.
    for (const [typed, held, saved] of [
      ['A\uFEFFB', 'A B', false],
      ['A\u0085B', 'A B', true],
    ] as const) {
      const first = await openDetail()
      ;(first.el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
      await flush()
      type(first.el.querySelector('[data-project-editor=overview] [data-field=title]'), typed)
      await flush()
      expect(await stored()).toHaveLength(1)
      endPage()

      startPage()
      const { el } = await openDetail(() => detail(5, held))
      if (saved) {
        await vi.waitFor(async () => expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toEqual([]))
      } else {
        await recoveredDraft(el)
        expect(await stored()).toHaveLength(1)
        ;(el.querySelector('[data-prks-recovered-draft] [data-action=discard]') as HTMLButtonElement | null)?.click()
        await flush()
      }
      endPage()
      idb = createFakeIdb()
      startPage()
    }
  })

  it('keeps a draft of an earlier Library that the Project seems to hold', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed before the restore')
    endPage()

    startPage('2')
    const { el } = await openDetail(() => ({ ...detail(9), purpose: 'Typed before the restore' }))
    expect((await recoveredDraft(el)).textContent).toContain('Typed before the restore')
    await flush()
    await settle()
    expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toHaveLength(1)
  })

  it('keeps a draft whose text only an older copy of the Project holds', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed after the copy')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el } = await openDetail(() => ({ ...detail(3), purpose: 'Typed after the copy' }))
    expect((await recoveredDraft(el)).textContent).toContain('Typed after the copy')
    expect(await stored()).toHaveLength(1)
  })

  it('opens no editor on a draft that lost its last edit after it was listed', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed before the long edit')
    expect(await stored()).toHaveLength(1)
    const [record] = await page!.rt.store.listByEntity('project-record', 'RP-1')
    endPage()

    startPage()
    const { el } = await openDetail()
    const listed = await recoveredDraft(el)
    await page!.rt.store.applyEmergencyEntry({ pageInstanceId: record!.owner.pageInstanceId } as never, {
      draftId: record!.draftId,
      kind: 'project-record',
      entityType: 'project',
      entityId: 'RP-1',
      generation: record!.generation + 1,
      committedGeneration: record!.generation,
      body: null,
    })
    ;(listed.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    const draft = await recoveredDraft(el)
    expect(draft.textContent).toContain('Your last edit is not in this text.')
    expect(draft.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
  })

  it('keeps a draft listed when Continue editing cannot take it', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Still here')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el } = await openDetail()
    const listed = await recoveredDraft(el)
    const adopt = page!.rt.writers.adopt
    page!.rt.writers.adopt = () => Promise.reject(new Error('The transaction was aborted.'))
    ;(listed.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    page!.rt.writers.adopt = adopt
    expect(el.querySelector('[data-project-editor=overview]')).toBeNull()
    expect((await recoveredDraft(el)).textContent).toContain('Still here')
  })

  it('lists a changed state and a cleared text field of a recovered draft', async () => {
    const first = await openDetail()
    ;(first.el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const paused = first.el.querySelector<HTMLInputElement>('[data-project-editor=overview] input[value="paused"]')!
    paused.click()
    expect(paused.checked).toBe(true)
    type(first.el.querySelector('[data-project-editor=overview] [data-field=purpose]'), '')
    await flush()
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { state: 'paused', purpose: '' } }])
    endPage()

    startPage()
    const { el } = await openDetail()
    const draft = await recoveredDraft(el)
    const listed = [...draft.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent])
    expect(listed).toEqual([
      ['State', 'Paused'],
      ['Purpose', 'No text'],
    ])
    expect(draft.querySelector('[data-prks-role=project-recovered-copy]')).not.toBeNull()
  })

  it('keeps a draft that reverses a queued change the server then refused', async () => {
    const { el, queue } = await openDetail()
    await typePurpose(el, 'Queued first')
    submit(el, 'overview')
    await flush()
    await settle()
    expect(queue.rows).toHaveLength(1)
    await typePurpose(el, 'Adorno on Beethoven')
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Adorno on Beethoven' } }])
    endPage()

    // Another page drained the queue: the server refused the first change. The server is not reachable now.
    startPage()
    window.prksOfflineReadEntity = (async () => ({ source: 'cache', value: detail(4) })) as unknown as typeof window.prksOfflineReadEntity
    const again = await openDetail()
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
  })

  it('keeps a reversal that only a later cached copy seems to hold', async () => {
    const { el, queue } = await openDetail()
    await typePurpose(el, 'Queued first')
    submit(el, 'overview')
    await flush()
    await settle()
    expect(queue.rows).toHaveLength(1)
    await typePurpose(el, 'Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
    endPage()

    // The copy moved on for another field; the server is not reachable and holds another purpose by now.
    startPage()
    const cached = { ...detail(6), scope: 'Changed elsewhere' }
    window.prksOfflineReadEntity = (async () => ({ source: 'cache', value: cached })) as unknown as typeof window.prksOfflineReadEntity
    const again = await openDetail()
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
  })

  it('takes no proof from a read that was cancelled before a read from the cache', async () => {
    const { el, queue } = await openDetail()
    await typePurpose(el, 'Queued first')
    submit(el, 'overview')
    await flush()
    await settle()
    expect(queue.rows).toHaveLength(1)
    await typePurpose(el, 'Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    let answer: ((value: unknown) => void) | null = null
    let reads = 0
    window.prksOfflineReadEntity = ((_kind: string, _id: string, _path: string, opts?: { signal?: AbortSignal }) => {
      reads += 1
      if (reads > 1) return Promise.resolve({ source: 'cache', value: detail(4) })
      // The answer is parsed; the read then waits for the queue position, past its cancellation.
      void opts
      return new Promise((resolve) => (answer = resolve))
    }) as unknown as typeof window.prksOfflineReadEntity
    const again = await openDetail()
    await vi.waitFor(() => expect(answer).not.toBeNull())
    await prksQueryClient().cancelQueries()
    await refreshProjects()
    await flush()
    expect(reads).toBeGreaterThan(1)
    answer!({ source: 'server', value: detail(4) })
    await flush()
    expect(projectServerRead('RP-1')).toBeNull()
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    await new Promise((resolve) => setTimeout(resolve, 50))
    await flush()
    expect(await stored()).toHaveLength(1)
  })

  it('drops a draft when the server then answers with the same record that the cache gave', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Held by both')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const held = { ...detail(5), purpose: 'Held by both' }
    let source = 'cache'
    window.prksOfflineReadEntity = (async () => ({ source, value: held })) as unknown as typeof window.prksOfflineReadEntity
    const again = await openDetail()
    await recoveredDraft(again.el)
    expect(await stored()).toHaveLength(1)

    source = 'server'
    await refreshProjects()
    await vi.waitFor(async () => expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toEqual([]))
    expect(again.el.querySelector('[data-prks-recovered-draft]')).toBeNull()
  })

  it('takes no proof from a read that was cancelled and then answered', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Held by the server')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    let answer: ((value: unknown) => void) | null = null
    window.prksOfflineReadEntity = (() => new Promise((resolve) => (answer = resolve))) as unknown as typeof window.prksOfflineReadEntity
    await openDetail()
    await vi.waitFor(() => expect(answer).not.toBeNull())
    await prksQueryClient().cancelQueries()
    answer!({ source: 'server', value: { ...detail(5), purpose: 'Held by the server' } })
    await flush()
    expect(projectServerRead('RP-1')).toBeNull()
    expect(await stored()).toHaveLength(1)
  })

  it('keeps a reversal of a queued change while the queue of the new page is not read yet', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Queued first')
    submit(first.el, 'overview')
    await flush()
    await settle()
    const [waiting] = first.queue.rows
    await typePurpose(first.el, 'Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    // A new page starts without the queue of the page before it.
    window.prksProjectOperations = (async () => []) as unknown as typeof window.prksProjectOperations
    await refreshProjectOperations()
    let release: () => void = () => {}
    // Another field changed elsewhere: the answer is newer than the draft and holds the purpose the draft restores.
    const again = await openDetail(() => detail(5), (queue) => {
      queue.rows.push({ ...waiting })
      const read = window.prksProjectOperations!
      const held = new Promise<void>((resolve) => (release = resolve))
      window.prksProjectOperations = (() => held.then(() => read())) as typeof window.prksProjectOperations
    })
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await stored()).toHaveLength(1)
    release()
    await flush()
    await settle()
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
  })

  it('keeps a reversal of a queued change when the queue cannot be read', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Queued first')
    submit(first.el, 'overview')
    await flush()
    await settle()
    const [waiting] = first.queue.rows
    await typePurpose(first.el, 'Adorno on Beethoven')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    window.prksProjectOperations = (async () => []) as unknown as typeof window.prksProjectOperations
    await refreshProjectOperations()
    let broken = true
    const again = await openDetail(() => detail(5), (queue) => {
      queue.rows.push({ ...waiting })
      const store = window.prksSync!.store as unknown as { listOperations: () => Promise<unknown> }
      const list = store.listOperations
      store.listOperations = () => (broken ? Promise.reject(new Error('storage')) : list())
    })
    expect((await recoveredDraft(again.el)).textContent).toContain('Adorno on Beethoven')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await stored()).toHaveLength(1)
    broken = false
    await refreshProjectOperations()
    await flush()
    expect(await stored()).toHaveLength(1)
  })

  it('keeps a draft whose queued Save another tab replaced since the queue was read', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed here')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const again = await openDetail()
    await recoveredDraft(again.el)
    const op = (purpose: string) => ({
      op_id: 'op-other', operation: 'SET_PROJECT_FIELDS', entity_type: 'project', entity_id: 'RP-1', status: 'pending', sequence: 1,
      payload: { fields: { purpose } }, base_revision: 4, local_context: null, server_result: null, attempt_count: 0,
      created_at: '2026-12-07T00:00:00.000Z',
    })
    let reads = 0
    window.prksProjectOperations = (async () => [op(reads++ ? 'Typed in the other tab' : 'Typed here')]) as unknown as typeof window.prksProjectOperations
    again.queue.emit()
    await vi.waitFor(() => expect(reads).toBeGreaterThan(1))
    await flush()
    await settle()
    expect(await stored()).toHaveLength(1)
    expect((await recoveredDraft(again.el)).textContent).toContain('Typed here')
  })

  it('drops a draft whose title was typed after a byte order mark that a Save removes', async () => {
    const first = await openDetail()
    ;(first.el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(first.el.querySelector('[data-project-editor=overview] [data-field=title]'), '﻿Late style')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el } = await openDetail(() => detail(5, 'Late style'))
    await vi.waitFor(async () => expect(await page!.rt.store.listByEntity('project-record', 'RP-1')).toEqual([]))
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()
  })

  it('leaves the timeline of the linked records for the editor of a link', async () => {
    const linked = () => ({ ...detail(4), links: detail(4).links.map((link) => ({ ...link, question_id: null })) })
    const first = await openDetail(linked)
    ;(first.el.querySelector('[data-prks-project-link="RL-1"] button') as HTMLButtonElement).click()
    await flush()
    type(first.el.querySelector('[data-prks-project-link="RL-1"] textarea[id$="-note"]'), 'Check the autograph')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el } = await openDetail(linked)
    const draft = await recoveredDraft(el)
    ;(el.querySelector('[data-prks-role=timeline-switch] button:last-child') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    expect(el.querySelector<HTMLTextAreaElement>('[data-prks-project-link="RL-1"] textarea[id$="-note"]')?.value).toBe('Check the autograph')
  })

  it('keeps a draft that Continue editing opened on a cached copy with the same text', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Same as the copy')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const cached = { ...detail(5), purpose: 'Same as the copy' }
    window.prksOfflineReadEntity = (async () => ({ source: 'cache', value: cached })) as unknown as typeof window.prksOfflineReadEntity
    const { el } = await openDetail()
    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    expect(el.querySelector('[data-project-editor=overview]')).not.toBeNull()
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Same as the copy' } }])
  })

  it('keeps a recovered field that equals the cached copy as a change of the resumed draft', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Same as the copy')
    type(first.el.querySelector('[data-project-editor=overview] [data-field=scope]'), 'Only the late quartets')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    let answer: { source: string; value: unknown } = { source: 'cache', value: { ...detail(5), purpose: 'Same as the copy' } }
    window.prksOfflineReadEntity = (async () => answer) as unknown as typeof window.prksOfflineReadEntity
    const { el } = await openDetail()
    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    type(el.querySelector('[data-project-editor=overview] [data-field=description]'), 'Typed after the resume')
    await flush()
    expect(await stored()).toEqual([
      {
        record: { kind: 'project', id: 'RP-1' },
        changes: { purpose: 'Same as the copy', scope: 'Only the late quartets', description: 'Typed after the resume' },
      },
    ])

    // Another tab moved the cached copy for another field: that is still no answer of the server.
    answer = { source: 'cache', value: { ...detail(6, 'Renamed elsewhere'), purpose: 'Same as the copy' } }
    await refreshProjects()
    await flush()
    await settle()
    await flush()
    expect(await stored()).toEqual([
      {
        record: { kind: 'project', id: 'RP-1' },
        changes: { purpose: 'Same as the copy', scope: 'Only the late quartets', description: 'Typed after the resume' },
      },
    ])

    answer = { source: 'server', value: { ...detail(7, 'Renamed elsewhere'), purpose: 'Saved on the server' } }
    await refreshProjects()
    await flush()
    await settle()
    await flush()
    const purpose = el.querySelector('[data-project-editor=overview] [data-field=purpose]') as HTMLTextAreaElement
    expect(purpose.value).toBe('Same as the copy')
    expect(el.querySelector('[data-project-editor=overview]')!.textContent).toContain('Saved on the server')
  })

  it('keeps a recovered field as a change when a later cached copy first holds its text', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed before the crash')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    let answer: { source: string; value: unknown } = { source: 'cache', value: detail(5) }
    window.prksOfflineReadEntity = (async () => answer) as unknown as typeof window.prksOfflineReadEntity
    const { el } = await openDetail()
    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()

    // Another tab cached a copy that holds the text; the server has moved on since.
    answer = { source: 'cache', value: { ...detail(6), purpose: 'Typed before the crash' } }
    await refreshProjects()
    await flush()
    await settle()
    await flush()
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Typed before the crash' } }])

    answer = { source: 'server', value: { ...detail(7), purpose: 'Saved on the server' } }
    await refreshProjects()
    await flush()
    await settle()
    await flush()
    const purpose = el.querySelector('[data-project-editor=overview] [data-field=purpose]') as HTMLTextAreaElement
    expect(purpose.value).toBe('Typed before the crash')
    expect(el.querySelector('[data-project-editor=overview]')!.textContent).toContain('Saved on the server')
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Typed before the crash' } }])
  })

  it('lists a draft again when its Discard could not be stored', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Not gone')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const drafts = projectDrafts('RP-1', 'pane-discard')
    await vi.waitFor(async () => {
      await drafts.load()
      expect(drafts.recovered.value).toHaveLength(1)
    })
    const discardReviewed = page!.rt.discardReviewed
    page!.rt.discardReviewed = () => Promise.reject(new Error('storage'))
    await drafts.discard(drafts.recovered.value[0]!)
    expect(drafts.recovered.value).toHaveLength(1)
    page!.rt.discardReviewed = discardReviewed
    await drafts.discard(drafts.recovered.value[0]!)
    expect(drafts.recovered.value).toEqual([])
    drafts.close()
  })

  it('releases the writer of a draft whose removal could not be stored', async () => {
    const drafts = projectDrafts('RP-1', 'pane-release')
    const open = page!.rt.writers.openWriter.bind(page!.rt.writers)
    let writer: ReturnType<typeof open> | null = null
    page!.rt.writers.openWriter = (spec) => (writer = open(spec))
    drafts.hold('project:RP-1', {
      record: { kind: 'project', id: 'RP-1' }, title: '', fields: [], changes: { purpose: 'x' }, opened: { purpose: '' }, baseRevision: 4,
    })
    writer!.discard = () => Promise.reject(new Error('storage'))
    const release = vi.spyOn(writer!, 'release')
    drafts.hold('project:RP-1', null)
    await settle()
    await flush()
    expect(release).toHaveBeenCalled()
    drafts.close()
  })

  it('offers no Continue editing for a link draft while its own removal waits after the deletion of its question failed', async () => {
    const first = await openDetail()
    const link = first.el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;(link.querySelector('button') as HTMLButtonElement).click()
    await flush()
    type(link.querySelector('textarea[id$="-note"]'), 'Check the autograph')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    window.prksConfirmDestructive = vi.fn(async () => true)
    const { el } = await openDetail(() => detail(5))
    await recoveredDraft(el)
    const store = window.prksSync!.store as unknown as { deleteProjectRecord: (...args: unknown[]) => Promise<unknown> }
    const writes: { fail: (error: Error) => void }[] = []
    store.deleteProjectRecord = () => new Promise((_resolve, reject) => writes.push({ fail: reject }))
    const question = el.querySelector('[data-prks-project-question="RQ-2"]') as HTMLElement
    ;(question.querySelector('[data-prks-role=project-question-delete]') as HTMLButtonElement).click()
    await flush()
    await flush()
    ;(el.querySelector('[data-prks-project-link="RL-1"] [data-prks-role=project-link-remove]') as HTMLButtonElement).click()
    await flush()
    await flush()
    expect(writes).toHaveLength(2)

    writes[0].fail(new Error('storage'))
    await flush()
    await settle()
    await flush()
    expect((await recoveredDraft(el)).querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()

    writes[1].fail(new Error('storage'))
    await flush()
    await settle()
    await flush()
    expect((await recoveredDraft(el)).querySelector('[data-prks-role=project-recovered-resume]')).not.toBeNull()
  })

  it('keeps the draft of a Save that fails after the page was left', async () => {
    const { el, tab, queue } = await openDetail()
    await typePurpose(el, 'Never queued')
    expect(await stored()).toHaveLength(1)
    let fail: (reason: Error) => void = () => undefined
    queue.store.saveProjectRecord = () => new Promise((_, reject) => (fail = reject))
    submit(el, 'overview')
    await flush()
    dismissRouteSurface(tab)
    await flush()
    fail(new Error('The transaction was aborted.'))
    await flush()
    await settle()
    expect(await stored()).toEqual([{ record: { kind: 'project', id: 'RP-1' }, changes: { purpose: 'Never queued' } }])

    const again = await openDetail()
    expect((await recoveredDraft(again.el)).textContent).toContain('Never queued')
  })

  it('offers the draft on a page opened before the Save of an earlier page failed', async () => {
    const { el, tab, queue } = await openDetail()
    await typePurpose(el, 'Never queued')
    let fail: (reason: Error) => void = () => undefined
    queue.store.saveProjectRecord = () => new Promise((_, reject) => (fail = reject))
    submit(el, 'overview')
    await flush()
    dismissRouteSurface(tab)
    await flush()

    const again = await openDetail()
    await flush()
    await settle()
    expect(again.el.querySelector('[data-prks-recovered-draft]')).toBeNull()
    fail(new Error('The transaction was aborted.'))
    expect((await recoveredDraft(again.el)).textContent).toContain('Never queued')
  })

  it('lets the draft go when a Save reaches the queue after the page was left', async () => {
    const { el, tab, queue } = await openDetail()
    await typePurpose(el, 'Queued late')
    expect(await stored()).toHaveLength(1)
    let done: (value: never) => void = () => undefined
    queue.store.saveProjectRecord = () => new Promise((resolve) => (done = resolve))
    submit(el, 'overview')
    await flush()
    dismissRouteSurface(tab)
    await flush()
    expect(await stored()).toHaveLength(1)
    done(null as never)
    await flush()
    await settle()
    expect(await stored()).toEqual([])
  })

  it('offers copy and discard for a draft whose Project cannot be read', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed before the cache went')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    fakeServer({ 'GET /api/projects/RP-1': () => ({ status: 500, body: { error: 'Unavailable.' } }) })
    fakeQueue()
    const el = host()
    presentProjectDetail({ owner: { ...owner('project-detail'), tabId: 'tab-failed' }, host: el, projectId: 'RP-1', generation: 1 })
    const draft = await recoveredDraft(el)
    expect(el.querySelector('#prks-project-overview-edit')).toBeNull()
    expect(draft.textContent).toContain('Typed before the cache went')
    expect(draft.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
    expect(draft.querySelector('[data-prks-role=project-recovered-copy]')).not.toBeNull()
    expect(draft.querySelector('[data-prks-role=project-recovered-discard]')).not.toBeNull()
  })

  it('opens a recovered draft on the question as its remounted editor shows it', async () => {
    const first = await openDetail()
    const asked = first.el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    ;(asked.querySelector('[data-prks-role=project-question-edit]') as HTMLButtonElement).click()
    await flush()
    type(asked.querySelector('textarea[id$="-notes"]'), 'Compare op. 111')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const base = detail(5)
    const [question, problem] = base.questions
    const parent = { ...question, id: 'RQ-3', statement: 'Which works count?', order_index: 3 }
    const moved = { ...question, parent_question_id: 'RQ-3' as string | null, statement: 'What is late style now?', revision: 1 }
    let served = { ...base, questions: [question, problem, parent] }
    const { el, queue } = await openDetail(() => served)
    await recoveredDraft(el)
    served = { ...base, questions: [moved as typeof question, problem, parent] }
    await refreshProjects()
    await flush()

    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    const form = el.querySelector('[data-prks-project-question="RQ-1"] form') as HTMLFormElement
    expect((form.querySelector('textarea[id$="-notes"]') as HTMLTextAreaElement).value).toBe('Compare op. 111')
    form.dispatchEvent(new Event('submit'))
    await flush()
    await settle()
    expect(queue.last('SET_PROJECT_QUESTION_FIELDS')).toMatchObject({
      base_revision: 1, payload: { fields: { notes: 'Compare op. 111' } },
    })
  })

  it('shows the value saved elsewhere for a field the resumed draft also changed', async () => {
    const first = await openDetail()
    const asked = first.el.querySelector('[data-prks-project-question="RQ-1"]') as HTMLElement
    ;(asked.querySelector('[data-prks-role=project-question-edit]') as HTMLButtonElement).click()
    await flush()
    type(asked.querySelector('textarea[id$="-notes"]'), 'Mine')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const base = detail(5)
    const [question, ...others] = base.questions
    const { el, queue } = await openDetail(() => ({ ...base, questions: [{ ...question, notes: 'Theirs', revision: 1 }, ...others] }))
    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    const form = el.querySelector('[data-prks-project-question="RQ-1"] form') as HTMLFormElement
    expect((form.querySelector('textarea[id$="-notes"]') as HTMLTextAreaElement).value).toBe('Mine')
    expect(form.querySelector('[data-prks-elsewhere=notes]')?.textContent).toContain('Theirs')
    expect(form.querySelector('[data-prks-elsewhere=statement]')).toBeNull()
    form.querySelector<HTMLInputElement>('input[value=saved]')!.click()
    await flush()
    expect((await stored()).length).toBeGreaterThan(0)
    form.dispatchEvent(new Event('submit'))
    await flush()
    expect(queue.rows).toEqual([])
    expect(form.isConnected).toBe(false)
  })

  it('opens a recovered overview draft on the Project as read now, after its editor was opened and cancelled', async () => {
    const first = await openDetail()
    ;(first.el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    type(first.el.querySelector('[data-project-editor=overview] [data-field=purpose]'), 'Read before')
    type(first.el.querySelector('[data-project-editor=overview] [data-field=scope]'), 'Only the sonatas')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    let served = { ...detail(5), purpose: 'Read before' }
    const { el } = await openDetail(() => served)
    await recoveredDraft(el)
    ;(el.querySelector('#prks-project-overview-edit') as HTMLButtonElement).click()
    await flush()
    const cancel = [...el.querySelectorAll('[data-project-editor=overview] button')].find((b) => b.textContent?.trim() === 'Cancel')
    ;(cancel as HTMLButtonElement).click()
    await flush()
    served = { ...detail(6), purpose: 'Read after' }
    await refreshProjects()
    await flush()

    const draft = await recoveredDraft(el)
    ;(draft.querySelector('[data-prks-role=project-recovered-resume]') as HTMLButtonElement).click()
    await flush()
    await settle()
    await flush()
    const form = el.querySelector('[data-project-editor=overview]') as HTMLFormElement
    expect((form.querySelector('[data-field=purpose]') as HTMLTextAreaElement).value).toBe('Read before')
    expect((form.querySelector('[data-field=scope]') as HTMLTextAreaElement).value).toBe('Only the sonatas')
  })

  it('leaves a discarded draft out of a listing that read it before the discard', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Discard me')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const drafts = projectDrafts('RP-1', 'tab-listing')
    await drafts.load()
    expect(drafts.recovered.value).toHaveLength(1)
    const getBody = page!.rt.store.getBody
    let release: (() => void) | null = null
    page!.rt.store.getBody = async (id) => {
      const row = await getBody(id)
      await new Promise<void>((resolve) => (release = resolve))
      return row
    }
    const listing = drafts.load()
    await vi.waitFor(() => expect(release).not.toBeNull())
    page!.rt.store.getBody = getBody
    await drafts.discard(drafts.recovered.value[0]!)
    release!()
    await listing
    expect(drafts.recovered.value).toEqual([])
    drafts.close()
  })

  it('lists a changed field by its name, not by a value another field shares', async () => {
    const { el } = await openDetail(() => ({ ...detail(4), scope: 'Same words' }))
    await typePurpose(el, 'Same words')
    await new Promise((resolve) => setTimeout(resolve, IDLE_WRITE_MS + 50))
    await settle()
    const [record] = await page!.rt.store.listByEntity('project-record', 'RP-1')
    const text = parseDraftText((await page!.rt.store.getBody(record.draftId))!.body)
    expect(text?.fields.map((field) => field.value)).toEqual(['Same words'])
  })

  it('keeps a draft stored when its page closes while Continue editing is still opening it', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Still wanted')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const closing = projectDrafts('RP-1', 'pane-closing')
    await vi.waitFor(async () => {
      await closing.load()
      expect(closing.recovered.value).toHaveLength(1)
    })
    const taking = closing.take('project:RP-1', closing.recovered.value[0])
    closing.close()
    expect(await taking).toBe(false)
    await settle()

    const next = projectDrafts('RP-1', 'pane-next')
    await vi.waitFor(async () => {
      await next.load()
      expect(next.recovered.value.map((draft) => draft.changes)).toEqual([{ purpose: 'Still wanted' }])
    })
    next.close()
  })

  it('lists a draft again when its record left the page while Continue editing was opening it', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Still wanted')
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const drafts = projectDrafts('RP-1', 'pane-late')
    await vi.waitFor(async () => {
      await drafts.load()
      expect(drafts.recovered.value).toHaveLength(1)
    })
    expect(await drafts.take('project:RP-1', drafts.recovered.value[0], () => false)).toBe(false)
    expect(drafts.recovered.value.map((draft) => draft.changes)).toEqual([{ purpose: 'Still wanted' }])
    expect(await drafts.take('project:RP-1', drafts.recovered.value[0])).toBe(true)
    expect(drafts.recovered.value).toEqual([])
    drafts.close()
  })

  it('keeps a recovered draft for copy while the removal of its link is being queued and after it', async () => {
    const first = await openDetail()
    const link = first.el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;(link.querySelector('button') as HTMLButtonElement).click()
    await flush()
    type(link.querySelector('textarea[id$="-note"]'), 'Check the autograph')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    const { el, queue } = await openDetail(() => detail(5))
    await recoveredDraft(el)
    const store = window.prksSync!.store as unknown as { deleteProjectRecord: (...args: unknown[]) => Promise<unknown> }
    const write = store.deleteProjectRecord
    let release: () => void = () => {}
    store.deleteProjectRecord = (...args) => new Promise<void>((resolve) => (release = resolve)).then(() => write(...args))
    ;(el.querySelector('[data-prks-project-link="RL-1"] [data-prks-role=project-link-remove]') as HTMLButtonElement).click()
    await flush()
    const during = await recoveredDraft(el)
    expect(during.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
    expect(during.querySelector('[data-prks-role=project-recovered-copy]')).not.toBeNull()

    release()
    await flush()
    await settle()
    await flush()
    expect(queue.last('DELETE_PROJECT_LINK').entity_id).toBe('RL-1')
    expect(el.querySelector('[data-prks-project-link="RL-1"]')).toBeNull()
    const after = await recoveredDraft(el)
    expect(after.textContent).toContain('Check the autograph')
    expect(after.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
    expect(await stored()).toHaveLength(1)
  })

  it('offers no Continue editing for a link draft while the deletion of its question is being queued', async () => {
    const first = await openDetail()
    const link = first.el.querySelector('[data-prks-project-link="RL-1"]') as HTMLElement
    ;(link.querySelector('button') as HTMLButtonElement).click()
    await flush()
    type(link.querySelector('textarea[id$="-note"]'), 'Check the autograph')
    await flush()
    expect(await stored()).toHaveLength(1)
    endPage()

    startPage()
    window.prksConfirmDestructive = vi.fn(async () => true)
    const { el } = await openDetail(() => detail(5))
    await recoveredDraft(el)
    const store = window.prksSync!.store as unknown as { deleteProjectRecord: (...args: unknown[]) => Promise<unknown> }
    const write = store.deleteProjectRecord
    let release: () => void = () => {}
    store.deleteProjectRecord = (...args) => new Promise<void>((resolve) => (release = resolve)).then(() => write(...args))
    const question = el.querySelector('[data-prks-project-question="RQ-2"]') as HTMLElement
    ;(question.querySelector('[data-prks-role=project-question-delete]') as HTMLButtonElement).click()
    await flush()
    await flush()
    expect((await recoveredDraft(el)).querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()

    release()
    await flush()
    await settle()
    await flush()
    const after = await recoveredDraft(el)
    expect(after.textContent).toContain('Check the autograph')
    expect(after.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
  })

  it('lists the older text for copy and discard when the last edit was too large to keep', async () => {
    const first = await openDetail()
    await typePurpose(first.el, 'Typed before the long edit')
    expect(await stored()).toHaveLength(1)
    const [record] = await page!.rt.store.listByEntity('project-record', 'RP-1')
    endPage()

    startPage()
    const merged = await page!.rt.store.applyEmergencyEntry({ pageInstanceId: record!.owner.pageInstanceId } as never, {
      draftId: record!.draftId,
      kind: 'project-record',
      entityType: 'project',
      entityId: 'RP-1',
      generation: record!.generation + 1,
      committedGeneration: record!.generation,
      body: null,
    })
    expect(merged).toBe('tail-missing')
    window.prksConfirmDestructive = vi.fn(async () => true)
    const { el } = await openDetail()
    const draft = await recoveredDraft(el)
    expect(draft.textContent).toContain('Typed before the long edit')
    expect(draft.textContent).toContain('Your last edit is not in this text.')
    expect(draft.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
    expect(draft.querySelector('[data-prks-role=project-recovered-copy]')).not.toBeNull()
    ;(draft.querySelector('[data-prks-role=project-recovered-discard]') as HTMLButtonElement).click()
    await flush()
    await settle()
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()
    expect((await page!.rt.store.listByEntity('project-record', 'RP-1')).filter((r) => r.status !== 'discarded')).toEqual([])
  })

  it('offers copy and discard only for a draft whose question is gone', async () => {
    const first = await openDetail()
    const question = first.el.querySelector('[data-prks-project-question]') as HTMLElement
    ;(question.querySelector('[data-prks-role=project-question-edit]') as HTMLButtonElement).click()
    await flush()
    type(question.querySelector('textarea[id$="-notes"]'), 'Compare op. 111')
    await flush()
    await settle()
    expect(await stored()).toEqual([{ record: { kind: 'question', id: 'RQ-1' }, changes: { notes: 'Compare op. 111' } }])
    endPage()

    startPage()
    window.prksConfirmDestructive = vi.fn(async () => true)
    const base = detail(5)
    const { el } = await openDetail(() => ({ ...base, questions: base.questions.slice(1) }))
    const draft = await recoveredDraft(el)
    expect(draft.textContent).toContain('Compare op. 111')
    expect(draft.querySelector('[data-prks-role=project-recovered-resume]')).toBeNull()
    ;(draft.querySelector('[data-prks-role=project-recovered-discard]') as HTMLButtonElement).click()
    await flush()
    await settle()
    expect(el.querySelector('[data-prks-recovered-draft]')).toBeNull()
    expect(await stored()).toEqual([])
  })
})
