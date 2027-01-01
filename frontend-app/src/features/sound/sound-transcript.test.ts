import '../../../../frontend/js/research-links.js'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Recording, TranscriptCue, TranscriptName } from '../../api/recordings'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { assessDetailEditLeave, detailEditOwnerKey, useDetailEditLeave } from '../detail-edit-leave'
import SoundTranscript from './SoundTranscript.vue'

enableAutoUnmount(afterEach)

const cues: TranscriptCue[] = [
  { at_ms: 1000, end_ms: 2000, text: 'He first says twenty ships.' },
  { at_ms: 5000, end_ms: null, text: 'Later Đorđe says thirty.' },
  { at_ms: null, end_ms: null, text: 'The end.' },
]
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const requests: { method: string; id: string; body: Record<string, unknown>; query: string }[] = []
/** What the server holds, by id. */
let held: Map<string, TranscriptName & { cues: TranscriptCue[] }>
let time = 0
let refuse: (() => Response) | null
const state = (transcripts: TranscriptName[] = [...held.values()]) => ({
  changed: ++time, duration_ms: null, marks: [], transcripts: transcripts.map(({ id, name, revision }) => ({ id, name, revision })),
})

beforeEach(() => {
  requests.length = 0
  refuse = null
  held = new Map([['TR-A', { id: 'TR-A', name: 'talk.sr.srt', revision: 1, cues }]])
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const [path, query = ''] = String(url).split('?')
    const id = path!.split('/').pop()!
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : {}
    requests.push({ method, id, body, query })
    if (refuse) return refuse()
    if (method === 'GET') return json(held.get(id))
    if (method === 'DELETE') {
      held.delete(id)
      return json(state())
    }
    held.set(id, { id, name: body.name, revision: Number(body.revision ?? 0) + 1, cues: body.cues })
    return json(state())
  })
})
afterEach(() => vi.unstubAllGlobals())

async function show(over: { found?: string[]; time?: number } = {}) {
  const recording = reactive({ ...state(), changed: 0 }) as unknown as Recording
  const wrapper = mount(SoundTranscript, { attachTo: document.body, props: { workId: 'W-1', assetId: 'AS-1', recording, time: 0, ...over } })
  await flushPromises()
  return wrapper
}
type Page = Awaited<ReturnType<typeof show>>
const texts = (page: Page) => page.findAll('.sound-transcript__text').map((row) => row.text())
const press = async (page: Page, label: string) => {
  await page.findAll('button').find((one) => one.text() === label)!.trigger('click')
  await flushPromises()
}
async function pick(page: Page, name: string, content: string) {
  const picker = page.get('input[type="file"]').element as HTMLInputElement
  Object.defineProperty(picker, 'files', { configurable: true, value: [new File([content], name)] })
  picker.dispatchEvent(new Event('change'))
  await nextTick()
  await vi.waitFor(() => expect(page.findAll('[aria-busy="true"]')).toHaveLength(0))
  await flushPromises()
}

describe('the transcript of a recording', () => {
  it('shows what is said, marks the present part and plays from another one', async () => {
    const page = await show({ time: 5.2 })
    expect(texts(page)).toEqual(cues.map((cue) => cue.text))
    expect(page.get('.sound-transcript__list').attributes('lang')).toBe('sr')
    expect(page.get('[aria-current="true"]').text()).toContain('thirty')
    await page.get('[aria-label="Play from 0:01"]').trigger('click')
    await page.findAll('.sound-transcript__text')[1]!.trigger('click')
    await page.findAll('.sound-transcript__text')[2]!.trigger('click')
    expect(page.emitted('play')).toEqual([[1], [5]])
    await page.setProps({ time: 2 })
    expect(page.get('[aria-current="true"]').text()).toContain('twenty')
  })

  it('finds in the text and marks what it found', async () => {
    const page = await show()
    const find = page.get('input[type="search"]')
    await find.setValue('djordje')
    expect(texts(page)).toEqual(['Later Đorđe says thirty.'])
    expect(page.get('mark').text()).toBe('Đorđe')
    expect(page.text()).toContain('1 place')
    await find.setValue('forty')
    expect(page.text()).toContain('The transcript has no such text.')
    await find.setValue('')
    expect(texts(page)).toHaveLength(3)
  })

  it('opens at the first text of the search that it holds', async () => {
    const page = await show({ found: ['twenty thirty', 'thirty', 'twenty'] })
    expect((page.get('input[type="search"]').element as HTMLInputElement).value).toBe('thirty')
    expect(texts(page)).toEqual(['Later Đorđe says thirty.'])
  })

  it('adds a file and shows it', async () => {
    held.clear()
    const page = await show()
    expect(page.text()).toContain('No transcript yet.')
    await pick(page, 'talk.en.vtt', 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ method: 'PUT', body: { name: 'talk.en.vtt', revision: null, cues: [{ at_ms: 1000, end_ms: 2000, text: 'Hello' }] } })
    expect(requests[0]!.id).toMatch(/^TR-[0-9A-F]{32}$/)
    expect(texts(page)).toEqual(['Hello'])
    expect(document.activeElement?.textContent).toContain('Add another')
  })

  it('makes no other change while it reads a file', async () => {
    const page = await show()
    let done: (bytes: ArrayBuffer) => void = () => {}
    vi.spyOn(File.prototype, 'arrayBuffer').mockReturnValueOnce(new Promise((resolve) => { done = resolve }))
    const picking = pick(page, 'new.txt', 'New')
    await flushPromises()
    await press(page, 'Delete')
    expect(requests.map(({ method }) => method)).toEqual(['GET'])
    done(new TextEncoder().encode('New').buffer as ArrayBuffer)
    await picking
    expect(requests.map(({ method }) => method)).toEqual(['GET', 'PUT'])
  })

  it('takes no answer that it cannot read', async () => {
    refuse = () => json({ id: 'TR-A', name: 'talk.srt', revision: 1 })
    const page = await show()
    expect(page.text()).toContain('PRKS answered in')
    refuse = () => json({ error: 'x', code: 'TRANSCRIPT_CHANGED', recording: { changed: 1 } }, 409)
    await pick(page, 'new.txt', 'New')
    expect(page.findAll('button').some((one) => one.text() === 'Retry')).toBe(true)
  })

  it('tells why it did not take a file, and sends nothing', async () => {
    const page = await show()
    await pick(page, 'talk.docx', 'x')
    expect(page.get('[role="alert"]').text()).toContain('Choose an SRT, VTT or text file.')
    expect(requests.map(({ method }) => method)).toEqual(['GET'])
  })

  it('replaces the shown one, and not one that somebody else changed', async () => {
    const page = await show()
    await press(page, 'Replace')
    await pick(page, 'new.srt', '00:00:01,000 --> 00:00:02,000\nNew')
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', id: 'TR-A', body: { revision: 1 } })
    expect(texts(page)).toEqual(['New'])
    held.set('TR-A', { id: 'TR-A', name: 'theirs.srt', revision: 5, cues: [{ at_ms: 0, end_ms: null, text: 'Theirs' }] })
    let first = true
    refuse = () => (first ? (first = false, json({ error: 'x', code: 'TRANSCRIPT_CHANGED', recording: state([{ id: 'TR-A', name: 'theirs.srt', revision: 5 }]) }, 409)) : json(held.get('TR-A')))
    await press(page, 'Replace')
    await pick(page, 'mine.srt', '00:00:01,000 --> 00:00:02,000\nMine')
    expect(page.get('[role="alert"]').text()).toContain('changed in another window')
    expect(texts(page)).toEqual(['Theirs'])
    expect(page.get('[data-transcript-unsaved]').text()).toContain('mine.srt')
    refuse = null
    await press(page, 'Add as another transcript')
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { name: 'mine.srt', revision: null } })
    expect(requests.at(-1)!.id).not.toBe('TR-A')
    expect([texts(page), page.find('[data-transcript-unsaved]').exists()]).toEqual([['Mine'], false])
  })

  it('deletes one, shows the next, and Undo brings it back under a new id', async () => {
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'English' }] })
    const page = await show()
    await press(page, 'Delete')
    expect(requests.at(-2)).toMatchObject({ method: 'DELETE', id: 'TR-A', query: 'revision=1' })
    expect(texts(page)).toEqual(['English'])
    expect(document.activeElement?.textContent).toContain('Undo')
    await press(page, 'Undo')
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { name: 'talk.sr.srt', cues, revision: null } })
    expect(requests.at(-1)!.id).not.toBe('TR-A')
    expect(texts(page)).toEqual(cues.map((cue) => cue.text))
    expect(page.findAll('option').map((one) => one.text())).toEqual(['talk.en.srt', 'talk.sr.srt'])
  })

  it('opens the transcript that has the words of the search', async () => {
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'Many brigantines' }] })
    const into = HTMLElement.prototype.scrollIntoView = vi.fn()
    const page = await show({ found: ['brigantines'] })
    expect(into.mock.contexts).toEqual([page.element])
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
    expect(texts(page)).toEqual(['Many brigantines'])
    expect((page.get('select').element as HTMLSelectElement).value).toBe('TR-B')
    expect((page.get('input[type="search"], .sound-transcript__find input').element as HTMLInputElement).value).toBe('brigantines')
    expect(texts(await show({ found: ['no such words'] }))).toHaveLength(3)
  })

  it('prefers the transcript with the whole phrase to one with a word of it', async () => {
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'Ships with tall masts' }] })
    held.set('TR-C', { id: 'TR-C', name: 'talk.de.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'Three tall ships' }] })
    const page = await show({ found: ['tall ships', 'tall', 'ships'] })
    expect(texts(page)).toEqual(['Three tall ships'])
    expect((page.get('.sound-transcript__find input').element as HTMLInputElement).value).toBe('tall ships')
  })

  it('prefers the whole words of a phrase to the same letters inside other words', async () => {
    held.set('TR-A', { id: 'TR-A', name: 'talk.sr.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'A course in art-history' }] })
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'The chart history' }] })
    expect(texts(await show({ found: ['art history'] }))).toEqual(['A course in art-history'])
  })

  it('finds words that stand in two rows, and a word that is cut between them', async () => {
    const cut = [{ text: 'chapter one over-' }, { text: 'all is long' }, { text: 'and ends' }].map((cue) => ({ at_ms: null, end_ms: null, ...cue }))
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: cut })
    for (const [words, found] of [['overall', 2], ['one overall', 2], ['long and', 2], ['one overall is long and', 3]] as const) {
      const page = await show({ found: [words] })
      expect([words, texts(page)]).toEqual([words, cut.map(({ text }) => text).slice(words === 'long and' ? 1 : 0).slice(0, found)])
      page.unmount()
    }
    const page = await show({ found: ['overall'] })
    await page.get('.sound-transcript__find input').setValue('all long')
    expect(texts(page)).toEqual(['all is long'])
    page.unmount()
    const sung = ['we sailed the North', '♪', '...', '♪', 'Sea that winter']
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: sung.map((text) => ({ at_ms: null, end_ms: null, text })) })
    expect(texts(await show({ found: ['North Sea'] }))).toEqual(sung)
  })

  it('offers to look again when the transcript that may have the words could not be read', async () => {
    held.set('TR-B', { id: 'TR-B', name: 'talk.en.srt', revision: 1, cues: [{ at_ms: 0, end_ms: null, text: 'Many brigantines' }] })
    const usual = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => (String(url).includes('TR-B') ? json({}, 500) : usual(url, init)))
    const page = await show({ found: ['brigantines'] })
    expect(texts(page)).toHaveLength(3)
    expect(page.get('[role="alert"]').text()).toContain('may be in it')
    await press(page, 'Retry')
    expect(page.find('[role="alert"]').exists()).toBe(true)
    vi.stubGlobal('fetch', usual)
    await press(page, 'Retry')
    expect([texts(page), page.find('[role="alert"]').exists()]).toEqual([['Many brigantines'], false])
  })

  it('shows the row of a phrase that is written with other signs', async () => {
    const page = await show({ found: ['says: "thirty"'] })
    expect(texts(page)).toEqual(['Later Đorđe says thirty.'])
    expect(page.get('mark').text()).toBe('says thirty')
  })

  it('stays at the first match when the recording opens at a later one', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, Number(this.dataset.cue ?? 0) * 500, 100, 100)
    })
    const scrolled = async (found?: string[]) => (await show({ time: 5.2, found })).get('.sound-transcript__list').element.scrollTop
    expect(await scrolled(['says'])).toBe(0)
    expect(await scrolled()).toBeGreaterThan(0)
    spy.mockRestore()
  })

  it('keeps each file that was not saved until it is sent again or discarded', async () => {
    const page = await show()
    const waiting = () => page.findAll('[data-transcript-unsaved] span').map((one) => one.text())
    refuse = () => { throw new TypeError('Failed to fetch') }
    await pick(page, 'one.srt', '00:00:01,000 --> 00:00:02,000\nOne')
    await pick(page, 'two.srt', '00:00:01,000 --> 00:00:02,000\nTwo')
    const first = requests.find(({ body }) => body.name === 'one.srt')!
    refuse = null
    await press(page, 'Delete')
    await press(page, 'Undo')
    expect(waiting()).toEqual(['Not saved: one.srt', 'Not saved: two.srt'])
    await press(page, 'Retry')
    expect(requests.filter(({ method }) => method === 'PUT').at(-1)).toMatchObject({ id: first.id, body: first.body })
    expect(waiting()).toEqual(['Not saved: two.srt'])
    await press(page, 'Discard')
    expect(waiting()).toEqual([])
  })

  it('offers no change while it shows the words of an older revision', async () => {
    const page = await show()
    let answer: () => void = () => {}
    const fetched = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      await new Promise<void>((done) => { answer = done })
      return fetched(url, init)
    })
    held.set('TR-A', { id: 'TR-A', name: 'theirs.srt', revision: 2, cues: [{ at_ms: 0, end_ms: null, text: 'Theirs' }] })
    page.props('recording').transcripts = [{ id: 'TR-A', name: 'theirs.srt', revision: 2 }]
    await flushPromises()
    const button = (label: string) => page.findAll('button').find((one) => one.text() === label)!
    expect([button('Delete').attributes('disabled'), button('Replace').attributes('disabled'), texts(page)]).toEqual(['', '', []])
    answer()
    await flushPromises()
    vi.stubGlobal('fetch', fetched)
    await press(page, 'Delete')
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', query: 'revision=2' })
    await press(page, 'Undo')
    expect(texts(page)).toEqual(['Theirs'])
  })

  it('sends the same request again after a lost answer, also when the file is chosen again', async () => {
    held.clear()
    const page = await show()
    const file = '00:00:01,000 --> 00:00:02,000\nNew'
    refuse = () => { throw new TypeError('Failed to fetch') }
    await pick(page, 'new.srt', file)
    await press(page, 'Retry')
    await pick(page, 'new.srt', file)
    refuse = null
    await press(page, 'Retry')
    expect(new Set(requests.map(({ id }) => id)).size).toBe(1)
    expect(requests).toHaveLength(4)
    expect([texts(page), page.find('[role="alert"]').exists()]).toEqual([['New'], false])
    await pick(page, 'new.srt', file)
    expect(new Set(requests.map(({ id }) => id)).size).toBe(2)
  })

  it('asks before the pane drops a file that was not saved, beside another editor of the pane', async () => {
    const owner = { tabId: 'main' }
    const Other = defineComponent(() => {
      useDetailEditLeave(null, () => false, () => 'other')
      return () => null
    })
    const recording = reactive(state([])) as unknown as Recording
    const page = mount(() => [h(SoundTranscript, { workId: 'W-1', assetId: 'AS-1', recording, time: 0 }), h(Other)], {
      attachTo: document.body, global: { provide: { [detailEditOwnerKey as symbol]: owner } },
    })
    const confirm = window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    refuse = () => { throw new TypeError('Failed to fetch') }
    await pick(page as unknown as Page, 'new.srt', '00:00:01,000 --> 00:00:02,000\nNew')
    expect(await assessDetailEditLeave(owner)).toMatchObject({ status: 'rejected-unsaved-edit' })
    expect(confirm).toHaveBeenCalledWith({ message: 'The transcript that was not saved will be discarded.' })
    expect(pageLeaveGuard().held()).toEqual(['detail-edit:main'])
    refuse = null
    await press(page as unknown as Page, 'Retry')
    expect([await assessDetailEditLeave(owner), pageLeaveGuard().held()]).toEqual([null, []])
    delete window.prksConfirmUnsavedRouteLeave
  })

  it('asks before the pane drops a file that is still read, and sends nothing after that', async () => {
    const owner = { tabId: 'main' }
    const recording = reactive(state([])) as unknown as Recording
    const page = mount(SoundTranscript, {
      attachTo: document.body, props: { workId: 'W-1', assetId: 'AS-1', recording, time: 0 }, global: { provide: { [detailEditOwnerKey as symbol]: owner } },
    })
    const confirm = window.prksConfirmUnsavedRouteLeave = vi.fn(async () => true)
    let finish = (_: ArrayBuffer) => {}
    const file = new File([], 'new.srt')
    file.arrayBuffer = () => new Promise((done) => { finish = done })
    const picker = page.get('input[type="file"]').element
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
    picker.dispatchEvent(new Event('change'))
    await flushPromises()
    await assessDetailEditLeave(owner)
    expect(confirm).toHaveBeenCalledOnce()
    page.unmount()
    finish(new TextEncoder().encode('00:00:01,000 --> 00:00:02,000\nNew').buffer as ArrayBuffer)
    await flushPromises()
    expect(requests).toEqual([])
    delete window.prksConfirmUnsavedRouteLeave
  })

  it('takes another file after one that the device could not read', async () => {
    const page = await show()
    const picker = page.get('input[type="file"]').element
    const broken = new File([], 'gone.srt')
    broken.arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotReadableError'))
    Object.defineProperty(picker, 'files', { configurable: true, value: [broken] })
    picker.dispatchEvent(new Event('change'))
    await flushPromises()
    expect(page.get('[role="alert"]').text()).toContain('could not be opened')
    await pick(page, 'new.srt', '00:00:01,000 --> 00:00:02,000\nNew')
    expect(texts(page)).toEqual(['New'])
  })

  it('says that it could not be opened, and tries again', async () => {
    refuse = () => { throw new TypeError('Failed to fetch') }
    const page = await show()
    expect(page.get('[role="alert"]').text()).toContain('could not be opened')
    refuse = null
    await press(page, 'Retry')
    expect(texts(page)).toHaveLength(3)
  })
})
