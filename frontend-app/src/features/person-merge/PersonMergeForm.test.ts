import '../../../../frontend/js/research-links.js'
import { defineComponent, h, nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import PersonMergeForm from './PersonMergeForm.vue'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { dialogsClosed, provideDialogId, resetDialogsForTest } from '../../modal/dialogs'
import { installCoordinator, removeCoordinator, type Send } from '../../api/coordinator.fixtures'

type Form = InstanceType<typeof PersonMergeForm>

interface StubWindow {
  prksOfflinePeopleFetch?: () => Promise<{ value: unknown[] | null } | null>
  closeModals?: () => void
  openModal?: (id: string, options?: unknown) => void
  prksNavigate?: (hash: string, options?: unknown) => void
  prksOfflineSettleMergedPerson?: (result: unknown) => Promise<boolean>
  prksOfflineBeginMerge?: (repair: unknown) => Promise<boolean>
  prksOfflineAbandonMerge?: (repair: unknown) => Promise<void>
  prksOfflineCommitMerge?: (repair: unknown) => Promise<boolean>
  prksOfflineHoldMerge?: (repair: unknown) => Promise<boolean>
}

const SOURCE = { id: `P-${'A'.repeat(32)}`, first_name: 'I.', last_name: 'Kant', aliases: '' }
const TARGET = { id: `P-${'B'.repeat(32)}`, first_name: 'Immanuel', last_name: 'Kant', aliases: 'Kant',
  assigned_roles: ['Author'] }
const MERGED = { status: 'merged', person_id: SOURCE.id, target_person_id: TARGET.id, credits_moved: 2 }

function previewPayload(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: { id: SOURCE.id, name: 'I. Kant', aliases: '' },
    target: { id: TARGET.id, name: 'Immanuel Kant', aliases: 'Kant' },
    plan_token: 'a'.repeat(64),
    credits: { moved: 2, shared: 1, works: 3 },
    groups: { added: [{ id: 'PG-1', name: 'Idealists' }], shared: [] },
    aliases: { added: ['I. Kant'], after: 'Kant, I. Kant' },
    fields: { filled: [{ field: 'about', value: 'Philosopher' }],
      dropped: [{ field: 'birth_date', value: '1724', kept: '1724-04-22' }] },
    drafts: 0,
    portrait: 'none',
    ...changes,
  }
}

let wrapper: VueWrapper | null = null
let answers: Array<{ status: number, body: unknown }> = []
let fetchMock: ReturnType<typeof vi.fn>
const stubs = () => window as unknown as StubWindow

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

function confirm(): HTMLButtonElement {
  return document.getElementById('person-merge-confirm-btn') as HTMLButtonElement
}

/** The form as the body of its dialog, so `closeModals` runs its `closed()`. */
function mountInDialog(): void {
  wrapper?.unmount()
  const Host = defineComponent({
    setup() {
      provideDialogId('person-merge-modal')
      return () => h(PersonMergeForm)
    },
  })
  wrapper = mount(Host, { attachTo: '#host' })
  stubs().closeModals = vi.fn(() => dialogsClosed())
}

async function open(opener?: { tabId?: string, owns: () => boolean }): Promise<void> {
  const form = wrapper!.findComponent(PersonMergeForm).vm as unknown as Form
  window.prksOpenPersonMerge?.({ id: SOURCE.id, name: 'I. Kant' }, opener ? { opener } : undefined)
  await form.prepare(() => true)
  document.getElementById('person-merge-target-search')!.dispatchEvent(new Event('focus'))
  await flush()
}

async function pick(id: string): Promise<void> {
  const row = document.querySelector(`#person-merge-target-results [data-person-id="${id}"]`)
  if (!row) throw new Error(`no row ${id}`)
  row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  await flush()
}

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>'
  answers = []
  fetchMock = vi.fn(async () => {
    const next = answers.shift()
    if (!next) throw new Error('unexpected request')
    return new Response(JSON.stringify(next.body), { status: next.status })
  })
  vi.stubGlobal('fetch', fetchMock)
  installCoordinator(fetchMock as unknown as Send)
  const w = stubs()
  w.prksOfflinePeopleFetch = async () => ({ value: [SOURCE, TARGET] })
  w.closeModals = vi.fn()
  w.openModal = vi.fn()
  w.prksNavigate = vi.fn()
  w.prksOfflineSettleMergedPerson = vi.fn(async () => true)
  w.prksOfflineBeginMerge = vi.fn(async () => true)
  w.prksOfflineAbandonMerge = vi.fn(async () => {})
  w.prksOfflineCommitMerge = vi.fn(async () => true)
  w.prksOfflineHoldMerge = vi.fn(async () => true)
  wrapper = mount(PersonMergeForm, { attachTo: '#host' })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  removeCoordinator()
  vi.unstubAllGlobals()
  const w = stubs()
  delete w.prksOfflinePeopleFetch
  delete w.closeModals
  delete w.openModal
  delete w.prksNavigate
  delete w.prksOfflineSettleMergedPerson
  delete w.prksOfflineBeginMerge
  delete w.prksOfflineAbandonMerge
  delete w.prksOfflineCommitMerge
  delete w.prksOfflineHoldMerge
  resetDialogsForTest()
  document.body.innerHTML = ''
})

describe('Person merge dialog', () => {
  it('lists every other Person, with what tells them apart', async () => {
    await open()
    expect(stubs().openModal).toHaveBeenCalledWith('person-merge-modal', undefined)
    const rows = Array.from(document.querySelectorAll('#person-merge-target-results [data-person-id]'))
    expect(rows.map((row) => row.getAttribute('data-person-id'))).toEqual([TARGET.id])
    expect(rows[0]!.textContent).toContain('Aliases: Kant · Roles: Author')
  })

  it('puts exact names and individual aliases ahead of partial names before limiting', async () => {
    const partials = Array.from({ length: 55 }, (_, i) => ({
      id: 'partial-' + i, first_name: 'Immanuel', last_name: 'Kant ' + i,
    }))
    const alias = { id: 'alias', first_name: 'Emmanuel', last_name: 'K.', aliases: 'E. K., Immanuel Kant' }
    const folded = { id: 'folded', first_name: 'Anna', last_name: 'Weg', aliases: 'Straße' }
    stubs().prksOfflinePeopleFetch = async () => ({ value: [SOURCE, ...partials, alias, TARGET, folded] })
    await open()
    const input = document.getElementById('person-merge-target-search') as HTMLInputElement
    const search = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      await flush()
      return Array.from(document.querySelectorAll('[data-person-id]'), row => row.getAttribute('data-person-id'))
    }
    const ids = await search('  IMMANUEL kant ')
    expect(ids).toHaveLength(50)
    expect(ids.slice(0, 4)).toEqual([TARGET.id, alias.id, 'partial-0', 'partial-1'])
    expect(await search(SOURCE.id)).toEqual([])
    expect(await search(TARGET.id)).toEqual([TARGET.id])
    expect((await search(''))[0]).toBe('partial-0')
    expect(await search('STRASSE')).toEqual(['folded'])
    expect(await search('E. K.')).toEqual(['alias'])
    expect(confirm().disabled).toBe(true)
  })

  it('previews, merges with the token, then opens the Person kept', async () => {
    await open({ tabId: 'tab-2', owns: () => true })
    expect(wrapper!.get('#person-merge-confirm-btn').isVisible()).toBe(false)
    expect(confirm().disabled).toBe(true)
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    expect(wrapper!.get('#person-merge-confirm-btn').isVisible()).toBe(true)
    const summary = document.querySelector('[data-prks-role="person-merge-summary"]')?.textContent || ''
    expect(summary).toContain('Credits on 3 files change.')
    expect(summary).toContain('2 credits move to “Immanuel Kant”.')
    const birth = document.querySelector('[data-merge-field="birth_date"]')!
    expect(birth.querySelector('strong')?.textContent).toBe('birth date')
    expect(Array.from(birth.querySelectorAll('div'), row => row.textContent)).toEqual(['Kept1724-04-22', 'Discarded1724'])
    expect(confirm().disabled).toBe(false)
    answers.push({ status: 200, body: MERGED })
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
    expect(JSON.parse(String(init.body))).toEqual({ target_person_id: TARGET.id, plan_token: 'a'.repeat(64) })
    const key = (init.headers as Record<string, string>)['PRKS-Request-Key']
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const attempt = { person_id: SOURCE.id, target_person_id: TARGET.id, attempt_id: key }
    expect(stubs().prksOfflineBeginMerge).toHaveBeenCalledWith(attempt)
    expect(stubs().prksOfflineCommitMerge).toHaveBeenCalledWith(attempt)
    expect(stubs().prksOfflineSettleMergedPerson).not.toHaveBeenCalled()
    expect(refreshPins).toHaveBeenCalledOnce()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/people/${TARGET.id}`, { replace: true, tabId: 'tab-2' })
  })

  it('reads a new preview when the plan changed', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 409, body: { error: 'Changed.', code: 'MERGE_PLAN_CHANGED', plan_token: 'b'.repeat(64) } })
    answers.push({ status: 200, body: previewPayload({ plan_token: 'b'.repeat(64) }) })
    confirm().click()
    await flush()
    expect(document.querySelector('.prks-work-merge')?.textContent).toContain('changed since this preview')
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    answers.push({ status: 200, body: MERGED })
    confirm().click()
    await flush()
    const [, init] = fetchMock.mock.calls[3] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body)).plan_token).toBe('b'.repeat(64))
  })

  it('does not open the refusing Research Project once the opening tab moved on', async () => {
    let owned = true
    await open({ tabId: 'tab-2', owns: () => owned })
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 400, body: {
      error: 'Too long.', code: 'MERGE_LINK_NOTE_TOO_LONG', person_id: SOURCE.id, target_person_id: TARGET.id,
      project_id: 'RP-1', link_ids: ['RL-1'],
    } })
    confirm().click()
    await flush()
    owned = false
    ;(document.querySelector('[data-prks-role="person-merge-open-project"]') as HTMLButtonElement).click()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('opens the Research Project whose link notes refuse the merge', async () => {
    await open({ tabId: 'tab-2', owns: () => true })
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 400, body: {
      error: 'Too long.', code: 'MERGE_LINK_NOTE_TOO_LONG', person_id: SOURCE.id, target_person_id: TARGET.id,
      project_id: 'RP-1', link_ids: ['RL-1', 'RL-2'],
    } })
    confirm().click()
    await flush()
    expect(document.getElementById('person-merge-error')?.textContent).toContain('Research Project link')
    expect(document.activeElement).toBe(document.getElementById('person-merge-error'))
    const button = document.querySelector('[data-prks-role="person-merge-open-project"]') as HTMLButtonElement
    button.click()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith('#/projects/RP-1', { tabId: 'tab-2' })

    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    expect(document.querySelector('[data-prks-role="person-merge-open-project"]')).toBeNull()
  })

  it('finishes a merge whose answer was lost when the retry is refused PERSON_MERGED', async () => {
    await open({ owns: () => true })
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 409, body: {
      error: 'Merged.', code: 'PERSON_MERGED', person_id: SOURCE.id, target_person_id: TARGET.id,
    } })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineSettleMergedPerson).toHaveBeenCalledWith({
      person_id: SOURCE.id, target_person_id: TARGET.id,
    })
    // This attempt was refused: an earlier one made the merge.
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledWith(expect.objectContaining({ attempt_id: expect.any(String) }))
    expect(stubs().prksOfflineCommitMerge).not.toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/people/${TARGET.id}`, { replace: true })
    expect(document.getElementById('person-merge-error')?.textContent).toBe('')
  })

  it('opens the Person kept although closing the dialog starts a new opening', async () => {
    mountInDialog()
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 200, body: MERGED })
    confirm().click()
    await flush()
    expect(stubs().closeModals).toHaveBeenCalled()
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/people/${TARGET.id}`, { replace: true })
  })

  it('reconciles without navigating when the opening tab moved on during the merge', async () => {
    mountInDialog()
    let owns = true
    await open({ owns: () => owns })
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    confirm().click()
    await flush()
    owns = false
    answer(new Response(JSON.stringify(MERGED), { status: 200 }))
    await flush()
    expect(stubs().prksOfflineCommitMerge).toHaveBeenCalled()
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('makes the repair durable before it sends the merge, and sends nothing when it cannot', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    const sentBefore: number[] = []
    stubs().prksOfflineBeginMerge = vi.fn(async () => {
      sentBefore.push(fetchMock.mock.calls.length)
      return false
    })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineBeginMerge).toHaveBeenCalledWith({
      person_id: SOURCE.id, target_person_id: TARGET.id, attempt_id: expect.any(String),
    })
    expect(sentBefore).toEqual([1])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(document.getElementById('person-merge-error')?.textContent).toContain('Nothing was merged')
    expect(confirm().disabled).toBe(false)
  })

  it('drops the attempt after a refusal, and holds it when the answer was lost', async () => {
    const sentAttempt = (call: number): unknown => ({
      person_id: SOURCE.id, target_person_id: TARGET.id,
      attempt_id: ((fetchMock.mock.calls[call] as unknown as [string, RequestInit])[1].headers as
        Record<string, string>)['PRKS-Request-Key'],
    })
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    answers.push({ status: 404, body: { error: 'Gone.', code: 'ENTITY_NOT_FOUND' } })
    confirm().click()
    await flush()
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledWith(sentAttempt(1))
    expect(stubs().prksOfflineSettleMergedPerson).not.toHaveBeenCalled()
    let lost: unknown = null
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      lost = (init.headers as Record<string, string>)['PRKS-Request-Key']
      throw new TypeError('Failed to fetch')
    })
    confirm().click()
    await flush()
    const held = { person_id: SOURCE.id, target_person_id: TARGET.id, attempt_id: lost as unknown as string }
    expect(stubs().prksOfflineHoldMerge).toHaveBeenCalledWith(held)
    expect(held).not.toEqual(sentAttempt(1))
    expect(stubs().prksOfflineSettleMergedPerson).not.toHaveBeenCalled()
    expect(stubs().prksOfflineAbandonMerge).toHaveBeenCalledTimes(1)
    expect(stubs().prksNavigate).not.toHaveBeenCalled()
  })

  it('is not left busy on a page that cannot make a merge id', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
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

  it('sends nothing when the opening tab moved on', async () => {
    let owns = true
    await open({ owns: () => owns })
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    owns = false
    confirm().click()
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(stubs().closeModals).toHaveBeenCalled()
  })

  it('names a refusal in words', async () => {
    await open()
    answers.push({ status: 404, body: { error: 'No Person.', code: 'ENTITY_NOT_FOUND', person_id: TARGET.id } })
    await pick(TARGET.id)
    expect(document.getElementById('person-merge-error')?.textContent).toBe('That person no longer exists.')
    expect(confirm().disabled).toBe(true)
  })

  it('returns to the picker without committing the reviewed merge', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    const input = wrapper!.get('#person-merge-target-search')
    expect(input.isVisible()).toBe(false)
    await wrapper!.get('.merge-review-bar button').trigger('click')
    await flush()
    expect(document.activeElement).toBe(input.element)
    expect(input.isVisible()).toBe(true)
    expect(wrapper!.get('#person-merge-confirm-btn').isVisible()).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the previewed target while the merge runs', async () => {
    await open()
    answers.push({ status: 200, body: previewPayload() })
    await pick(TARGET.id)
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve }))
    confirm().click()
    await flush()
    const search = document.getElementById('person-merge-target-search') as HTMLInputElement
    search.dispatchEvent(new Event('focus'))
    search.dispatchEvent(new Event('input'))
    await flush()
    expect(document.getElementById('person-merge-target-results')!.classList.contains('hidden')).toBe(true)
    await pick(TARGET.id)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-prks-role="person-merge-summary"]')).not.toBeNull()
    answer(new Response(JSON.stringify(MERGED), { status: 200 }))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(stubs().prksNavigate).toHaveBeenCalledWith(`#/people/${TARGET.id}`, { replace: true })
  })

  it('says when the list of people could not be read, and reads it again', async () => {
    stubs().prksOfflinePeopleFetch = async () => { throw new Error('offline') }
    await open()
    const failed = () => document.querySelector('[data-prks-role="person-merge-people-error"]')
    expect(failed()?.textContent).toContain('Could not load the list of people')
    const search = document.getElementById('person-merge-target-search') as HTMLInputElement
    search.value = 'Kant'
    search.dispatchEvent(new Event('input'))
    await flush()
    expect(failed()).not.toBeNull()
    expect(document.getElementById('person-merge-target-results')?.textContent).toContain('could not be loaded')
    stubs().prksOfflinePeopleFetch = async () => ({ value: [SOURCE, TARGET] })
    ;(failed()!.querySelector('button') as HTMLButtonElement).click()
    await flush()
    expect(failed()).toBeNull()
    search.dispatchEvent(new Event('focus'))
    await flush()
    expect(document.querySelector(`#person-merge-target-results [data-person-id="${TARGET.id}"]`)).not.toBeNull()
  })
})
