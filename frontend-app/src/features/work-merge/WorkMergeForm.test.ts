import '../../../../frontend/js/research-links.js'
import { defineComponent, h, nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import WorkMergeForm from './WorkMergeForm.vue'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { factsPayload, previewPayload } from '../../api/work-merge.fixtures'
import { dialogsClosed, provideDialogId, resetDialogsForTest } from '../../modal/dialogs'
import { installCoordinator, removeCoordinator, type Send } from '../../api/coordinator.fixtures'

type Form = InstanceType<typeof WorkMergeForm>

interface StubWindow {
  prksOfflineWorksBrowseFetch?: () => Promise<{ value: unknown[] | null } | null>
  closeModals?: () => void
  openModal?: (id: string, options?: unknown) => void
  prksNavigate?: (hash: string, options?: unknown) => void
  prksOfflineSettleMergedWork?: (result: unknown) => Promise<boolean>
  prksOfflineBeginMerge?: (repair: unknown) => Promise<boolean>
  prksOfflineAbandonMerge?: (repair: unknown) => Promise<void>
  prksOfflineCommitMerge?: (repair: unknown) => Promise<boolean>
  prksOfflineHoldMerge?: (repair: unknown) => Promise<boolean>
}

const SOURCE = { id: 'W-AAAAAAAA', title: 'Draft copy' }
const prefix = 'p'.repeat(200)
const longNotes = {
  research: {
    source: { chars: 219, excerpt: prefix, text: `${prefix} kept by the source` },
    target: { chars: 219, excerpt: prefix, text: `${prefix} kept by the target` },
  },
  private: { source: { chars: 0, excerpt: '', text: '' }, target: { chars: 0, excerpt: '', text: '' } },
}
const TARGET = { id: 'W-BBBBBBBB', title: 'Ethics' }

let wrapper: VueWrapper | null = null
let answers: Array<{ status: number, body: unknown }> = []
let facts: unknown[] = []
let fetchMock: ReturnType<typeof vi.fn>
const stubs = () => window as unknown as StubWindow

async function flush(): Promise<void> {
  // The request coordinator pumps its queue across a few more promise hops.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 12; i++) {
      await Promise.resolve()
      await nextTick()
    }
  }
}

function confirm(): HTMLButtonElement {
  return document.getElementById('work-merge-confirm-btn') as HTMLButtonElement
}

async function open(opener?: { tabId?: string, owns: () => boolean }): Promise<void> {
  const form = wrapper!.vm as unknown as Form
  window.prksOpenWorkMerge?.(SOURCE, opener ? { opener } : undefined)
  await form.prepare(() => true)
  const search = document.getElementById('work-merge-target-search') as HTMLInputElement
  search.dispatchEvent(new Event('focus'))
  await flush()
}

async function pick(id: string): Promise<void> {
  const row = document.querySelector(`#work-merge-target-results [data-work-id="${id}"]`)
  if (!row) throw new Error(`no row ${id}`)
  row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  await flush()
}

async function choose(name: string, value: string): Promise<void> {
  const input = document.querySelector(`[data-merge-choice="${name}"] input[value="${value}"]`) as HTMLInputElement
  input.checked = true
  input.dispatchEvent(new Event('change'))
  await flush()
}

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>'
  answers = []
  facts = []
  fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith('/api/works/facts')) return new Response(JSON.stringify({ works: facts }), { status: 200 })
    const next = answers.shift()
    if (!next) throw new Error('unexpected request')
    return new Response(JSON.stringify(next.body), { status: next.status })
  })
  vi.stubGlobal('fetch', fetchMock)
  installCoordinator(fetchMock as unknown as Send)
  const w = stubs()
  w.prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, TARGET] })
  w.closeModals = vi.fn()
  w.openModal = vi.fn()
  w.prksNavigate = vi.fn()
  w.prksOfflineSettleMergedWork = vi.fn(async () => true)
  w.prksOfflineBeginMerge = vi.fn(async () => true)
  w.prksOfflineAbandonMerge = vi.fn(async () => {})
  w.prksOfflineCommitMerge = vi.fn(async () => true)
  w.prksOfflineHoldMerge = vi.fn(async () => true)
  wrapper = mount(WorkMergeForm, { attachTo: '#host' })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  removeCoordinator()
  vi.unstubAllGlobals()
  const w = stubs()
  delete w.prksOfflineWorksBrowseFetch
  delete w.closeModals
  delete w.openModal
  delete w.prksNavigate
  delete w.prksOfflineSettleMergedWork
  delete w.prksOfflineBeginMerge
  delete w.prksOfflineAbandonMerge
  delete w.prksOfflineCommitMerge
  delete w.prksOfflineHoldMerge
  document.body.innerHTML = ''
})

describe('Merge dialog', () => {
  it('keeps a failed file list distinct from no matches and retries the current query', async () => {
    stubs().prksOfflineWorksBrowseFetch = vi.fn().mockRejectedValue(new Error('unavailable'))
    const fallback = vi.fn().mockResolvedValue([])
    const consume = vi.fn().mockReturnValue({ message: 'Unavailable' })
    vi.stubGlobal('fetchWorks', fallback)
    vi.stubGlobal('prksConsumeApiError', consume)
    try {
      await open()
      const input = document.querySelector<HTMLInputElement>('#work-merge-target-search')!
      input.value = TARGET.title
      input.dispatchEvent(new Event('input'))
      await flush()
      expect(consume).toHaveBeenCalledWith(fallback.mock.calls[0]![0].errorOwner)
      expect(document.body.textContent).toContain('Could not load files')
      expect(document.body.textContent).not.toContain('No results found')
      const status = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent === 'Could not load files.')!
      expect(status.classList.contains('prks-sr-only')).toBe(true)
      consume.mockReturnValue(null)
      fallback.mockResolvedValue([SOURCE, TARGET])
      const retry = document.querySelector<HTMLButtonElement>('[data-prks-role="merge-retry"]')!
      retry.focus()
      retry.click()
      await flush()
      expect(input.value).toBe(TARGET.title)
      expect(document.activeElement).toBe(input)
      expect(document.querySelector('[data-work-id]')?.getAttribute('data-work-id')).toBe(TARGET.id)
      expect(document.querySelector('#work-merge-read-error')).toBeNull()
      expect(status.isConnected && status.textContent).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens for a file and lists every other file as the one to keep', async () => {
    await open()
    expect(stubs().openModal).toHaveBeenCalledWith('work-merge-modal', undefined)
    const rows = Array.from(document.querySelectorAll('#work-merge-target-results [data-work-id]'))
    expect(rows.map((row) => row.getAttribute('data-work-id'))).toEqual([TARGET.id])
  })

  it('ranks titles before limiting, supports author, year and ID, and keeps browsing order', async () => {
    const partials = Array.from({ length: 52 }, (_, i) => ({ id: 'partial-' + i, title: 'Applied ethics ' + i }))
    const kept = { ...TARGET, linked_authors: 'Spinoza', year: '1677' }
    const prefix = { id: 'prefix', title: 'Ethics revisited', author_text: 'Jan Smith' }
    const folded = { id: 'folded', title: 'Die Straße', author_text: 'Café Müller' }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, ...partials, prefix, kept, folded] })
    await open()
    const input = document.getElementById('work-merge-target-search') as HTMLInputElement
    const search = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flush()
      return Array.from(document.querySelectorAll('[data-work-id]'), row => row.getAttribute('data-work-id'))
    }
    const ids = await search(' ETHICS ')
    expect(ids).toHaveLength(50)
    expect(ids.slice(0, 4)).toEqual([TARGET.id, prefix.id, 'partial-0', 'partial-1'])
    expect(document.querySelector('.prks-work-merge__detail')?.textContent).toBe('Spinoza · 1677')
    expect(await search('smith')).toEqual([prefix.id])
    expect(await search('spinoza')).toEqual([TARGET.id])
    expect(await search('1677')).toEqual([TARGET.id])
    expect(await search('DIE STRASSE')).toEqual([folded.id])
    expect(await search('CAFÉ  MÜLLER')).toEqual([folded.id])
    expect(await search(SOURCE.id)).toEqual([])
    expect(await search(TARGET.id)).toEqual([TARGET.id])
    expect(document.querySelector('.prks-work-merge__detail')?.textContent).toContain(TARGET.id)
    expect((await search(''))[0]).toBe('partial-0')
    expect(confirm().disabled).toBe(true)
  })

  it('previews, waits for every answer, merges with the token, then opens the file kept', async () => {
    await open()
    expect(wrapper!.get('#work-merge-confirm-btn').isVisible()).toBe(false)
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    expect(wrapper!.get('#work-merge-confirm-btn').isVisible()).toBe(true)
    expect(document.querySelector('[data-prks-role="work-merge-summary"]')?.textContent).toContain('“Ethics” receives')
    expect(confirm().disabled).toBe(true)
    await choose('folder', 'target')
    expect(confirm().disabled).toBe(true)
    await choose('note:research', 'both')
    expect(confirm().disabled).toBe(false)
    const version = document.querySelector('[data-merge-version="version:MF-11111111:title"]') as HTMLInputElement
    version.checked = true
    version.dispatchEvent(new Event('change'))
    answers.push({ status: 200, body: {
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    } })
    const refreshPins = vi.fn()
    vi.stubGlobal('prksPins', { refresh: refreshPins })
    const cancel = vi.spyOn(prksQueryClient(), 'cancelQueries')
    const invalidate = vi.spyOn(prksQueryClient(), 'invalidateQueries')
    onTestFinished(() => {
      cancel.mockRestore()
      invalidate.mockRestore()
    })
    confirm().click()
    await flush()
    expect(cancel).toHaveBeenCalledWith({ queryKey: prksQueryKeys.projects.all() })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: prksQueryKeys.projects.all() })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: prksQueryKeys.mapPlaces.all() })
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      target_work_id: TARGET.id,
      plan_token: 'a'.repeat(64),
      choices: { folder: 'target', 'note:research': 'both', 'version:MF-11111111:title': 'target' },
    })
    const key = (init.headers as Record<string, string>)['PRKS-Request-Key']
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const attempt = { work_id: SOURCE.id, target_work_id: TARGET.id, attempt_id: key }
    expect(stubs().prksOfflineBeginMerge).toHaveBeenCalledWith(attempt)
    expect(stubs().prksOfflineCommitMerge).toHaveBeenCalledWith(attempt)
    expect(refreshPins).toHaveBeenCalledOnce()
    expect(stubs().prksOfflineSettleMergedWork).not.toHaveBeenCalled()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true })
  })

  it('reads a new preview when the plan changed, and asks again', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 409, body: {
      error: 'The Works changed since the preview.', code: 'MERGE_PLAN_CHANGED', plan_token: 'b'.repeat(64),
    } })
    answers.push({ status: 200, body: previewPayload({ choices: ['folder'], plan_token: 'b'.repeat(64) }) })
    confirm().click()
    await flush()
    expect(document.querySelector('.prks-work-merge')?.textContent).toContain('changed since this preview')
    expect(document.querySelector('[data-merge-choice="folder"]')).not.toBeNull()
    expect(confirm().disabled).toBe(true)
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('reconciles both Works after a merge even when the dialog was opened again meanwhile', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    confirm().click()
    await flush()
    await open()
    answer(new Response(JSON.stringify({
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    }), { status: 200 }))
    await flush()
    expect(stubs().prksOfflineCommitMerge).toHaveBeenCalledWith({
      work_id: SOURCE.id, target_work_id: TARGET.id, attempt_id: expect.any(String),
    })
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('navigates only the tab that opened it, while it still shows the source', async () => {
    await open({ tabId: 'tab-2', owns: () => true })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 200, body: {
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    } })
    confirm().click()
    await flush()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true, tabId: 'tab-2' })
  })

  it('still moves the opening tab to the file kept when the dialog closed during the merge', async () => {
    wrapper!.unmount()
    const host = mount(defineComponent({
      setup() {
        provideDialogId('work-merge-modal')
        return () => h(WorkMergeForm)
      },
    }), { attachTo: document.body })
    wrapper = host.findComponent(WorkMergeForm) as unknown as VueWrapper
    await open({ tabId: 'tab-1', owns: () => true })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    confirm().click()
    await flush()
    dialogsClosed()
    answer(new Response(JSON.stringify({
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    }), { status: 200 }))
    await flush()
    expect(stubs().closeModals).not.toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true, tabId: 'tab-1' })
    host.unmount()
    wrapper = null
    resetDialogsForTest()
  })

  it('opens the file kept when closing the dialog starts a new opening', async () => {
    wrapper!.unmount()
    const host = mount(defineComponent({
      setup() {
        provideDialogId('work-merge-modal')
        return () => h(WorkMergeForm)
      },
    }), { attachTo: document.body })
    wrapper = host.findComponent(WorkMergeForm) as unknown as VueWrapper
    stubs().closeModals = vi.fn(() => dialogsClosed())
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 200, body: {
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    } })
    confirm().click()
    await flush()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true })
    host.unmount()
    wrapper = null
    resetDialogsForTest()
  })

  it('does not open the refusing Research Project once the opening tab moved on', async () => {
    let owned = true
    await open({ tabId: 'tab-1', owns: () => owned })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 400, body: {
      error: 'Too long.', code: 'MERGE_LINK_NOTE_TOO_LONG', work_id: SOURCE.id, target_work_id: TARGET.id,
      project_id: 'RP-1', link_ids: ['RL-1'],
    } })
    confirm().click()
    await flush()
    owned = false
    ;(document.querySelector('[data-prks-role="work-merge-open-project"]') as HTMLButtonElement).click()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('opens the Research Project whose link notes refuse the merge', async () => {
    await open({ tabId: 'tab-1', owns: () => true })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 400, body: {
      error: 'Too long.', code: 'MERGE_LINK_NOTE_TOO_LONG', work_id: SOURCE.id, target_work_id: TARGET.id,
      project_id: 'RP-1', link_ids: ['RL-1', 'RL-2'],
    } })
    confirm().click()
    await flush()
    expect(document.getElementById('work-merge-error')?.textContent).toContain('Research Project link')
    expect(document.activeElement).toBe(document.getElementById('work-merge-error'))
    ;(document.querySelector('[data-prks-role="work-merge-open-project"]') as HTMLButtonElement).click()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith('#/projects/RP-1', { tabId: 'tab-1' })
  })

  it('finishes a merge whose answer was lost when the retry is refused WORK_MERGED', async () => {
    await open({ tabId: 'tab-1', owns: () => true })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 409, body: {
      error: 'That Work was merged into another one.', code: 'WORK_MERGED',
      work_id: SOURCE.id, target_work_id: TARGET.id,
    } })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineSettleMergedWork).toHaveBeenCalledWith({ work_id: SOURCE.id, target_work_id: TARGET.id })
    // This attempt was refused: an earlier one made the merge.
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledWith(expect.objectContaining({ attempt_id: expect.any(String) }))
    expect(stubs().prksOfflineCommitMerge).not.toHaveBeenCalled()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true, tabId: 'tab-1' })
  })

  it('repairs the cache but reports a merge into another Work as a refusal', async () => {
    await open({ tabId: 'tab-1', owns: () => true })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 409, body: {
      error: 'That Work was merged into another one.', code: 'WORK_MERGED',
      work_id: SOURCE.id, target_work_id: 'W-CCCCCCCC',
    } })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineSettleMergedWork).toHaveBeenCalledWith({ work_id: SOURCE.id, target_work_id: 'W-CCCCCCCC' })
    expect(stubs().closeModals).not.toHaveBeenCalled()
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
    expect(document.getElementById('work-merge-error')?.textContent).toBe('That file was already merged into another one.')
  })

  it('makes the repair durable before it sends the merge, and sends nothing when it cannot', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    const sentBefore: number[] = []
    stubs().prksOfflineBeginMerge = vi.fn(async () => {
      sentBefore.push(fetchMock.mock.calls.length)
      return false
    })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineBeginMerge).toHaveBeenCalledWith({
      work_id: SOURCE.id, target_work_id: TARGET.id, attempt_id: expect.any(String),
    })
    expect(sentBefore).toEqual([1])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(document.getElementById('work-merge-error')?.textContent).toContain('Nothing was merged')
    expect(confirm().disabled).toBe(false)
  })

  it('drops the attempt after a refusal, and holds it when the answer was lost', async () => {
    const attemptOf = (init: RequestInit): unknown => ({
      work_id: SOURCE.id, target_work_id: TARGET.id,
      attempt_id: (init.headers as Record<string, string>)['PRKS-Request-Key'],
    })
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    answers.push({ status: 404, body: { error: 'Gone.', code: 'ENTITY_NOT_FOUND' } })
    confirm().click()
    await flush()
    const refused = attemptOf((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1])
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledWith(refused)
    expect(stubs().prksOfflineSettleMergedWork).not.toHaveBeenCalled()
    let lost: unknown = null
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      lost = attemptOf(init)
      throw new TypeError('Failed to fetch')
    })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineHoldMerge).toHaveBeenCalledWith(lost)
    expect(lost).not.toEqual(refused)
    expect(stubs().prksOfflineSettleMergedWork).not.toHaveBeenCalled()
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledTimes(1)
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('sends no preview once the opening tab moved on', async () => {
    let owns = true
    await open({ tabId: 'tab-1', owns: () => owns })
    owns = false
    await pick(TARGET.id)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stubs().closeModals).toHaveBeenCalled()
  })

  it('is not left busy on a page that cannot make a merge id', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    const failure = vi.fn()
    wrapper!.vm.$.appContext.config.errorHandler = failure
    confirm().click()
    await flush()
    expect(failure).toHaveBeenCalledOnce()
    expect(stubs().prksOfflineBeginMerge).not.toHaveBeenCalled()
    expect(confirm().disabled).toBe(false)
  })

  it('sends no merge once the opening tab moved on during the preview', async () => {
    let owns = true
    await open({ tabId: 'tab-1', owns: () => owns })
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    await pick(TARGET.id)
    owns = false
    answer(new Response(JSON.stringify(previewPayload({ choices: [] })), { status: 200 }))
    await flush()
    confirm().click()
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(stubs().closeModals).toHaveBeenCalled()
  })

  it('reconciles but navigates nothing when the opening tab moved on during the merge', async () => {
    let owns = true
    await open({ tabId: 'tab-1', owns: () => owns })
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    await pick(TARGET.id)
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    confirm().click()
    await flush()
    owns = false
    answer(new Response(JSON.stringify({
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    }), { status: 200 }))
    await flush()
    expect(stubs().prksOfflineCommitMerge).toHaveBeenCalled()
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('previews the file to keep it opened with, without opening the list over it', async () => {
    answers.push({ status: 200, body: previewPayload({ choices: [] }) })
    const form = wrapper!.vm as unknown as Form
    window.prksOpenWorkMerge?.({ id: SOURCE.id }, { target: { id: TARGET.id, title: 'Stale title' }, opener: { owns: () => true } })
    await form.prepare(() => true)
    const search = document.getElementById('work-merge-target-search') as HTMLInputElement
    search.dispatchEvent(new Event('focus'))
    await flush()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain(`/api/works/${SOURCE.id}/merge-preview`)
    expect(JSON.parse(String(init.body))).toEqual({ target_work_id: TARGET.id })
    expect(search.value).toBe(TARGET.title)
    expect(document.getElementById('work-merge-target-results')?.classList.contains('hidden')).toBe(true)
    expect(document.querySelector('[data-merge-side="source"] .prks-work-merge__label')?.textContent).toBe('Draft copy')
    expect(confirm().disabled).toBe(false)
    answers.push({ status: 200, body: {
      status: 'merged', work_id: SOURCE.id, target_work_id: TARGET.id, manifestations_moved: 1,
    } })
    confirm().click()
    await flush()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${TARGET.id}`, { replace: true })
  })

  it('tells two files with one title apart and previews the one picked', async () => {
    const twin = { id: 'W-CCCCCCCC', title: 'Ethics', year: '2001', linked_authors: 'Grace Hopper' }
    const first = { ...TARGET, year: '1999', linked_authors: 'Ada Lovelace', manifestation_count: 2 }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, first, twin] })
    await open()
    const rows = Array.from(document.querySelectorAll('#work-merge-target-results [data-work-id]'))
    expect(rows.map((row) => row.querySelector('.prks-work-merge__detail')?.textContent)).toEqual([
      'Ada Lovelace · 1999 · 2 Versions · W-BBBBBBBB', 'Grace Hopper · 2001 · W-CCCCCCCC',
    ])
    answers.push({ status: 200, body: previewPayload({ target: { ...factsPayload(twin.id), title: twin.title } }) })
    await pick(twin.id)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ target_work_id: twin.id })
    expect(document.querySelector('[data-merge-side="target"]')?.textContent).toMatch(/Grace Hopper · 2001 · Added .*ID: W-CCCCCCCC/)
    expect(document.querySelector('[data-merge-side="source"]')?.textContent).toContain(SOURCE.id)
  })

  it('tells the files of the list apart by what is in them', async () => {
    const twin = { ...TARGET, id: 'W-CCCCCCCC' }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, TARGET, twin] })
    facts = [
      factsPayload(TARGET.id, { folder: { id: 'F-1', title: 'Reading' }, pages: 12, note_words: 1, highlights: 3, other_marks: 1, tags: 2 }),
      factsPayload(twin.id),
    ]
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await open()
      const text = (id: string) => document.querySelector(`#work-merge-target-results [data-work-id="${id}"]`)?.textContent ?? ''
      expect(text(twin.id)).toContain(twin.id)
      vi.advanceTimersByTime(200)
      await flush()
      expect(text(TARGET.id)).toMatch(/Added .*Reading.*12 pages · 1 word of notes · 3 highlights · 1 other mark · 2 tags/)
      expect(text(twin.id)).toMatch(/no notes · no highlights · no tags/)
      expect(text(twin.id)).not.toContain(twin.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('swaps the two files, marks the open one and keeps the new choice', async () => {
    window.location.hash = `#/works/${TARGET.id}` // Main shows another file than the pane that asks.
    vi.stubGlobal('prksFocusedRouteRecord', () => ({ name: 'work', params: { workId: SOURCE.id } }))
    try {
      await open()
      const left = { ...factsPayload(SOURCE.id, { highlights: 2 }), title: SOURCE.title }
      const right = { ...factsPayload(TARGET.id), title: TARGET.title }
      answers.push({ status: 200, body: previewPayload({ source: left, target: right }) })
      await pick(TARGET.id)
      await choose('folder', 'target')
      const here = () => wrapper!.get('[data-merge-here]').element.closest('dt')?.nextElementSibling?.getAttribute('data-merge-side')
      expect(here()).toBe('source')
      expect(wrapper!.find('[data-merge-holds-more]').exists()).toBe(true)
      answers.push({ status: 200, body: previewPayload({ source: right, target: left, plan_token: 'b'.repeat(64) }) })
      await wrapper!.get('[data-merge-swap]').trigger('click')
      await flush()
      const [url, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit]
      expect(url).toContain(`/api/works/${TARGET.id}/merge-preview`)
      expect(JSON.parse(String(init.body))).toEqual({ target_work_id: SOURCE.id })
      expect(here()).toBe('target')
      expect(wrapper!.find('[data-merge-holds-more]').exists()).toBe(false)
      expect(wrapper!.find('input[type="radio"]:checked').exists()).toBe(false)
      await choose('folder', 'target')
      await choose('note:research', 'both')
      answers.push({ status: 200, body: {
        status: 'merged', work_id: TARGET.id, target_work_id: SOURCE.id, manifestations_moved: 1,
      } })
      confirm().click()
      await flush()
      expect(stubs().prksOfflineBeginMerge).toHaveBeenCalledWith(expect.objectContaining({ work_id: TARGET.id, target_work_id: SOURCE.id }))
      expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/works/${SOURCE.id}`, { replace: true })
    } finally {
      vi.unstubAllGlobals()
      window.location.hash = ''
    }
  })

  it('keeps the first file to remove when the preview of the swap fails or is left', async () => {
    const other = { id: 'W-CCCCCCCC', title: 'Another edition' }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, TARGET, other] })
    const lastPreview = () => String((fetchMock.mock.calls as unknown as [string][]).filter(([url]) => url.includes('/merge-preview')).at(-1)?.[0])
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 503, body: { error: 'unavailable' } })
    await wrapper!.get('[data-merge-swap]').trigger('click')
    await flush()
    expect(lastPreview()).toContain(`/api/works/${TARGET.id}/`)
    expect(wrapper!.get('.modal-helper').text()).toContain(SOURCE.title)
    answers.push({ status: 200, body: previewPayload() })
    await pick(other.id)
    expect(lastPreview()).toContain(`/api/works/${SOURCE.id}/`)

    await wrapper!.get('[data-merge-swap]').trigger('click')
    await wrapper!.get('#work-merge-target-search').trigger('input')
    await flush()
    expect(wrapper!.get('.modal-helper').text()).toContain(SOURCE.title)
    expect(document.querySelector(`#work-merge-target-results [data-work-id="${SOURCE.id}"]`)).toBeNull()
  })

  it('keeps the ids of files that nothing else tells apart', async () => {
    const twin = { ...TARGET, id: 'W-CCCCCCCC' }
    const third = { ...TARGET, id: 'W-DDDDDDDD' }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, TARGET, twin, third] })
    facts = [factsPayload(TARGET.id), factsPayload(twin.id), factsPayload(third.id, { tags: 9 })]
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await open()
      vi.advanceTimersByTime(200)
      await flush()
      const shown = (id: string) => document.querySelector(`#work-merge-target-results [data-work-id="${id}"]`)?.textContent?.includes(id)
      expect([TARGET.id, twin.id, third.id].map(shown)).toEqual([true, true, false])
    } finally {
      vi.useRealTimers()
    }
  })

  it('looks for another file to merge the first one into after a swap', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 200, body: previewPayload({
      source: { ...factsPayload(TARGET.id), title: TARGET.title }, target: { ...factsPayload(SOURCE.id), title: SOURCE.title } }) })
    await wrapper!.get('[data-merge-swap]').trigger('click')
    await flush()
    await wrapper!.get('.merge-review-bar [aria-controls]').trigger('click')
    await flush()
    expect(wrapper!.get('.modal-helper').text()).toContain(SOURCE.title)
    expect(document.querySelector(`#work-merge-target-results [data-work-id="${SOURCE.id}"]`)).toBeNull()
  })

  it('jumps to an unanswered choice and clears answers when changing the target', async () => {
    const other = { id: 'W-CCCCCCCC', title: 'Another edition' }
    stubs().prksOfflineWorksBrowseFetch = async () => ({ value: [SOURCE, TARGET, other] })
    await open()
    const status = wrapper!.get('.merge-review-actions [role="status"]')
    expect(status.text()).toBe('')
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    const input = wrapper!.get('#work-merge-target-search')
    expect(input.isVisible()).toBe(false)
    await choose('folder', 'target')
    expect(wrapper!.get('.merge-review-actions [role="status"]').element).toBe(status.element)
    expect(status.text()).toBe('1 of 2 chosen')
    await wrapper!.get('.merge-review-actions button').trigger('click')
    expect(document.activeElement?.closest('fieldset')?.dataset.mergeChoice).toBe('note:research')
    expect(confirm().disabled).toBe(true)
    await wrapper!.get('.merge-review-bar [aria-controls]').trigger('click')
    await flush()
    expect(document.activeElement).toBe(input.element)
    expect(input.isVisible()).toBe(true)
    expect(wrapper!.find('[data-merge-choice]').exists()).toBe(false)
    expect(confirm().disabled).toBe(true)
    await input.setValue(other.title)
    await flush()
    answers.push({ status: 200, body: previewPayload({ target: { ...factsPayload(other.id), title: other.title } }) })
    await pick(other.id)
    const [, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ target_work_id: other.id })
    expect(wrapper!.get('[data-merge-side="target"]').text()).toContain(other.title)
    expect(wrapper!.find('input[type="radio"]:checked').exists()).toBe(false)
    expect(wrapper!.get('.merge-review-actions [role="status"]').text()).toBe('0 of 2 chosen')
  })

  it('lets two notes with one start be compared whole before choosing', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload({ notes: longNotes }) })
    await pick(TARGET.id)
    const compare = document.querySelector('[data-merge-choice="note:research"] [data-merge-compare]')
    expect(compare?.querySelectorAll('.prks-work-merge__notes > [data-merge-note]')).toHaveLength(2)
    expect(compare?.querySelector('[data-merge-note="source"]')?.textContent).toBe(`${prefix} kept by the source`)
    expect(compare?.querySelector('[data-merge-note="target"]')?.textContent).toBe(`${prefix} kept by the target`)
    expect(document.querySelector('[data-merge-choice="note:research"]')?.textContent)
      .toContain('the first 200 of 219 characters')
  })

  it.each([
    ['manifestation_credit_overrides (#60 Slice K): a Work-scoped credit differs', 'credited differently'],
    ['TOO_MANY_FILES', 'more than 200 under More files'],
  ])('shows why a blocked merge cannot run, and never enables it: %s', async (reason, text) => {
    await open()
    answers.push({ status: 200, body: previewPayload({ choices: [], blocked: [reason] }) })
    await pick(TARGET.id)
    expect(document.querySelector('[data-prks-role="work-merge-blocked"]')?.textContent).toContain(text)
    expect(confirm().disabled).toBe(true)
  })

  it('names a refused preview', async () => {
    await open()
    answers.push({ status: 409, body: { error: 'merged', code: 'WORK_MERGED', work_id: TARGET.id, target_work_id: 'W-CCCCCCCC' } })
    await pick(TARGET.id)
    expect(document.getElementById('work-merge-error')?.textContent).toBe('That file was already merged into another one.')
  })

  it('removes its bridge on unmount', () => {
    expect(typeof window.prksOpenWorkMerge).toBe('function')
    wrapper?.unmount()
    wrapper = null
    expect(window.prksOpenWorkMerge).toBeUndefined()
  })
})
