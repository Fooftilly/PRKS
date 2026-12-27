import '../../../../frontend/js/research-links.js'
import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BackupEntry } from '../../api/backups'
import { installCoordinator, removeCoordinator } from '../../api/coordinator.fixtures'
import { beginOpening, hideDialogs, showDialog } from '../../modal/dialogs'
import { createPrksQueryClient } from '../../query/client'
import SettingsDialogs from './SettingsDialogs.vue'
import { restoreSession } from './restore-session'

const MODAL = 'prks-bring-back-modal'
const entry = (kind: BackupEntry['kind'], id: string, title: string, state: BackupEntry['state'] = 'missing', needs: BackupEntry['needs'] = []): BackupEntry =>
  ({ kind, id, title, state, needs, changed_at: '2026-12-01T10:00:00+00:00' })

let library: BackupEntry[]
let answers: Record<string, () => Response | Promise<Response>>
let sent: { path: string; body: Record<string, unknown> }[]
let wrapper: VueWrapper

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const by = (id: string) => wrapper.get(`#prks-bring-back-${id}`)
const titles = () => wrapper.findAll('.bring-back__title').map((one) => one.text())
const boxes = () => wrapper.findAll<HTMLInputElement>('#prks-bring-back-list input')
const bodies = (path: string) => sent.filter((one) => one.path.endsWith(path)).map((one) => one.body)

async function open(): Promise<void> {
  showDialog(MODAL)
  beginOpening(MODAL)
  await flushPromises()
}

beforeEach(async () => {
  library = [
    entry('work', 'w1', 'Tea notes', 'missing', [{ kind: 'person', id: 'p1' }, { kind: 'tag', id: 't1' }]),
    entry('work', 'w2', 'Coffee notes', 'same'),
    entry('work', 'w3', 'Čaj', 'older'),
    entry('person', 'p1', 'Ada Example', 'missing', [{ kind: 'person_group', id: 'g1' }]),
    entry('person_group', 'g1', 'Writers'),
    entry('tag', 't1', 'drinks'),
  ]
  sent = []
  answers = {
    contents: () => json({ entries: library }),
    'bring-back': () => {
      library = library.map((one) => ({ ...one, state: 'same', needs: [] }))
      return json({ added: { work: 1, person: 1, tag: 1 } })
    },
  }
  installCoordinator(async (url, init) => {
    const path = String(url)
    sent.push({ path, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
    return answers[path.split('/').pop()!]!()
  })
  window.prksRefreshOpenPages = vi.fn()
  window.prksOfflineMarkRecordsAdded = vi.fn()
  restoreSession.token = 'uploaded'
  wrapper = mount(SettingsDialogs, {
    attachTo: document.body, global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  await open()
})

afterEach(() => {
  wrapper.unmount()
  hideDialogs()
  restoreSession.token = ''
  delete window.prksRefreshOpenPages
  delete window.prksOfflineMarkRecordsAdded
  removeCoordinator()
})

it('reads the backup again only after a running bring back has its answer', async () => {
  let finish!: (answer: Response) => void
  answers['bring-back'] = () => new Promise<Response>((resolve) => { finish = resolve })
  await boxes()[0]!.setValue(true)
  await by('submit').trigger('click')
  await flushPromises()
  hideDialogs()
  await open()
  expect(sent.map((one) => one.path.split('/').pop())).toEqual(['contents', 'bring-back'])
  finish(json({ added: { work: 1 } }))
  await flushPromises()
  expect(sent.map((one) => one.path.split('/').pop())).toEqual(['contents', 'bring-back', 'contents'])
  expect(restoreSession.token).toBe('uploaded')
})

it('lists what is missing, without tags, and finds an entry by its words', async () => {
  expect(bodies('contents')).toEqual([{ token: 'uploaded' }])
  expect(titles()).toEqual(['Tea notes', 'Ada Example', 'Writers'])
  await by('search').setValue('notes tea')
  expect(titles()).toEqual(['Tea notes'])
  await by('search').setValue('nothing like it')
  expect(wrapper.text()).toContain('No entry matches your search.')
})

it('shows every entry with its state, and only a missing one can be ticked', async () => {
  await wrapper.get('input[value="all"]').setValue()
  expect(titles()).toEqual(['Čaj', 'Coffee notes', 'Tea notes', 'Ada Example', 'Writers'])
  expect(boxes()).toHaveLength(3)
  expect(wrapper.get('[data-entry-state="older"]').text()).toContain('In your library, changed since')
})

it('names what comes with a choice, also what that needs', async () => {
  expect(by('submit').attributes('disabled')).toBeDefined()
  await boxes()[0]!.setValue(true)
  expect(by('selection').text()).toBe('Comes back: 1 file, together with 1 person, 1 people group, and 1 tag that they link to.')
  await boxes()[1]!.setValue(true)
  expect(by('selection').text()).toContain('Comes back: 1 file and 1 person, together with')
})

it('brings the choice back, says so, and reads the list and the open pages again', async () => {
  await boxes()[0]!.setValue(true)
  await by('submit').trigger('click')
  await flushPromises()
  expect(bodies('bring-back')).toEqual([{ token: 'uploaded', entries: [{ kind: 'work', id: 'w1' }] }])
  expect(by('done').text()).toBe('Back in your library: 1 file, 1 person, and 1 tag.')
  expect(wrapper.text()).toContain('Nothing is missing.')
  expect(window.prksRefreshOpenPages).toHaveBeenCalledOnce()
  expect(window.prksOfflineMarkRecordsAdded).toHaveBeenCalledOnce()
})

it('selects every match, not only the rows on screen', async () => {
  library = Array.from({ length: 150 }, (_, index) => entry('work', `n${index}`, `Paper ${index}`))
  await open()
  expect(titles()).toHaveLength(100)
  await by('more').trigger('click')
  await flushPromises()
  expect(titles()).toHaveLength(150)
  expect(document.activeElement).toBe(boxes()[100]!.element)
  await by('search').setValue('')
  await by('all').trigger('click')
  await by('submit').trigger('click')
  await flushPromises()
  expect(bodies('bring-back')[0]!.entries).toHaveLength(150)
})

it('keeps the choice when nothing was added, and reads the list again', async () => {
  answers['bring-back'] = () => json({ error: 'Nothing was brought back. The Library changed meanwhile; choose the entries again.', reason: 'library_changed' }, 409)
  await boxes()[0]!.setValue(true)
  await boxes()[2]!.setValue(true)
  library = library.map((one) => (one.id === 'g1' ? { ...one, state: 'same' } : one))
  await by('submit').trigger('click')
  await flushPromises()
  expect(by('failure').text()).toContain('The Library changed meanwhile')
  expect(bodies('contents')).toHaveLength(2)
  expect(by('selection').text()).toContain('Comes back: 1 file, together')
})

it('says that the answer was lost instead of that nothing was added', async () => {
  answers['bring-back'] = () => { throw new TypeError('network') }
  await boxes()[0]!.setValue(true)
  await by('submit').trigger('click')
  await flushPromises()
  expect(by('failure').text()).toBe('PRKS did not answer. The list shows what is in your library now.')
  expect(window.prksOfflineMarkRecordsAdded).toHaveBeenCalledOnce()
})

it('asks for the file again once the upload is gone, and offers a retry for another failure', async () => {
  answers.contents = () => json({ error: 'An unexpected problem.' }, 500)
  await open()
  expect(wrapper.find('#prks-bring-back-retry').exists()).toBe(true)
  answers.contents = () => json({ error: 'Gone.', reason: 'unknown_token' }, 400)
  await by('retry').trigger('click')
  await flushPromises()
  expect(by('failure').text()).toContain('verify the file again')
  expect(restoreSession.token).toBe('')
  expect(wrapper.find('#prks-bring-back-retry').exists()).toBe(false)
})

it.each([
  ['a refusal', () => json({ error: 'Gone.', reason: 'unknown_token' }, 400), 0],
  ['a success', () => json({ added: { work: 1 } }), 1],
])('keeps another verified backup when %s arrives after the dialog closed', async (_name, answer, refreshed) => {
  let arrive = (_response: Response) => {}
  const late = new Promise<Response>((resolve) => { arrive = resolve })
  answers['bring-back'] = () => late
  await boxes()[0]!.setValue(true)
  await by('submit').trigger('click')
  hideDialogs()
  restoreSession.token = 'another'
  await open()
  arrive(answer())
  await flushPromises()
  expect(restoreSession.token).toBe('another')
  expect(titles()).toHaveLength(3)
  expect(wrapper.find('#prks-bring-back-failure').exists()).toBe(false)
  expect(wrapper.find('#prks-bring-back-done').exists()).toBe(false)
  expect(window.prksOfflineMarkRecordsAdded).toHaveBeenCalledTimes(refreshed)
})

it('sends the same entries again after a step-up, whatever a new opening shows', async () => {
  let prove!: (credential: unknown) => void
  window.prksGetPasskey = () => new Promise((resolve) => { prove = resolve }) as never
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    json(String(url).endsWith('/options') ? { passkey: {} } : { step_up_seconds_left: 300 })))
  answers['bring-back'] = () => (bodies('/bring-back').length === 1
    ? json({ error: 'step_up_required' }, 403) : json({ added: { work: 1 } }))
  await boxes()[0]!.setValue(true)
  await by('submit').trigger('click')
  await flushPromises()
  hideDialogs()
  await open()
  await boxes()[2]!.setValue(true)
  prove({ id: 'k' })
  await flushPromises()
  const [first, second] = bodies('/bring-back')
  expect(second).toEqual(first)
  expect(boxes()[2]!.element.checked).toBe(true)
  delete window.prksGetPasskey
  vi.unstubAllGlobals()
})
