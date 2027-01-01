import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Recording, TimeMark } from '../../api/recordings'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { assessDetailEditLeave, detailEditOwnerKey } from '../detail-edit-leave'
import { readOnly } from '../library-role/role'
import NowPlaying from './NowPlaying.vue'
import { player, stop } from './player'
import { soundOfWork, takeState } from './recordings'
import { FakeAudio, useFakeAudio } from './test-audio'
import WorkSoundPane from './WorkSoundPane.vue'

enableAutoUnmount(afterEach)

/** What the page's sign-in scope tells its listeners; set before the import that listens. */
const scope = vi.hoisted(() => {
  const listeners: ((event: { type?: string }) => void)[] = []
  window.prksBrowserScope = { subscribe: (listener) => { listeners.push(listener); return () => {} } }
  return { tell: (type: string) => { for (const listener of listeners) listener({ type }) } }
})

const mark = (over: Partial<TimeMark> = {}): TimeMark => ({ id: 'MK-A', at_ms: 192_000, name: 'Number of ships', revision: 1, ...over })
/** The server's `changed`, which only grows. */
let time = 0
/** The marks that the server holds. */
let held: TimeMark[] = []
const state = () => ({ changed: ++time, cover: null, duration_ms: 3_012_000, marks: held, transcripts: [] })
function kept(over: Partial<TimeMark>) {
  const one = mark(over)
  held = [...held.filter(({ id }) => id !== one.id), one].sort((a, b) => a.at_ms - b.at_ms)
  return state()
}
function dropped(path: string) {
  held = held.filter(({ id }) => id !== path.split('/').pop())
  return state()
}
const conflict = (recording: ReturnType<typeof state>) => json({ error: 'Changed.', code: 'MARK_CHANGED', recording }, 409)
const requests: { method: string; path: string; body: Record<string, unknown> }[] = []
let answer: (method: string, path: string, body: Record<string, unknown>) => Response
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
/** Told by the test: the size of the page's boxes. */
let resize: (width: number) => void
let number = 0

beforeEach(() => {
  useFakeAudio()
  requests.length = 0
  readOnly.value = false
  const watched = new Set<(entries: unknown[]) => void>()
  resize = (width) => { for (const tell of watched) tell([{ contentRect: { width } }]) }
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly tell: (entries: unknown[]) => void) {}
    observe() { watched.add(this.tell) }
    disconnect() { watched.delete(this.tell) }
  })
  answer = (method, path, body) => json(method === 'DELETE' ? dropped(path) : kept({ id: path.split('/').pop()!, at_ms: Number(body.at_ms), name: String(body.name), revision: Number(body.revision ?? 0) + 1 }))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    const path = String(url)
    if (path.includes('/api/assets/')) requests.push({ method: init.method ?? 'GET', path, body })
    return path.includes('/api/assets/') ? answer(init.method ?? 'GET', path.split('?')[0]!, body) : json({})
  })
})
afterEach(() => {
  stop()
  vi.unstubAllGlobals()
})

function show(over: Partial<Recording> = {}, place: { kind: 'time'; from: number; to?: number } | null = null, owner?: { tabId: string }) {
  const assetId = `AS-${++number}`
  const sound = soundOfWork({ id: 'W-1', recording: {
    url: `/api/assets/${assetId}/content?v=1`, format: 'mp3', content_type: 'audio/mpeg', byte_size: 48_234_496,
    duration_ms: 3_012_000, bars: Array(100).fill(100), marks: [mark(), mark({ id: 'MK-B', at_ms: 1_120_000, name: 'The Danica' })], transcripts: [], changed: 0, left_out: false, ...over,
  } })!
  held = [...sound.recording.marks]
  return mount(WorkSoundPane, { attachTo: document.body, global: { provide: owner ? { [detailEditOwnerKey as symbol]: owner } : {} }, props: { workId: 'W-1', title: 'Interview', sound, dated: '2026-06-08', permission: '', place } })
}
type Pane = ReturnType<typeof show>
const rows = (pane: Pane) => pane.findAll('.sound-marks__row').map((row) => row.text())
const press = async (pane: Pane, label: string) => {
  const button = pane.findAll('button').find((one) => one.text() === label || one.attributes('aria-label') === label)
  if (!button) throw new Error(`No button ${label}`)
  await button.trigger('click')
  await flushPromises()
}
const position = (pane: Pane) => pane.get('[role="slider"]')

describe('the page of a recording', () => {
  it('tells the date, the length and the file', () => {
    expect(show().get('.work-sound__facts').text()).toBe('Jun 8, 2026 · 50:12 · MP3 · 46 MB')
  })

  it('moves with the keyboard, and says where it is', async () => {
    const pane = show()
    expect(position(pane).attributes('aria-valuetext')).toBe('0:00 of 50:12')
    for (const [key, text] of [['PageUp', '1:00'], ['ArrowRight', '1:05'], ['ArrowLeft', '1:00'], ['End', '50:12'], ['PageDown', '49:12'], ['Home', '0:00'], ['ArrowLeft', '0:00']] as const) {
      await position(pane).trigger('keydown', { key })
      expect(position(pane).attributes('aria-valuetext')).toBe(`${text} of 50:12`)
    }
    await position(pane).trigger('keydown', { key: 'PageUp' })
    await position(pane).trigger('keydown', { key: ' ' })
    expect(player).toMatchObject({ playing: true, time: 60 })
    expect(document.getElementById(position(pane).attributes('aria-describedby')!)!.textContent).toContain('The loudest part is')
  })

  it('plays from a mark, and from the time of a followed link', async () => {
    const pane = show({}, { kind: 'time', from: 754 })
    expect(player).toMatchObject({ playing: true, time: 754 })
    await press(pane, 'Play from 18:40, The Danica')
    expect(player.time).toBe(1120)
  })

  it('says that the restored backup did not hold the recording, and keeps its marks', async () => {
    const pane = show({ left_out: true, duration_ms: null, bars: null }, { kind: 'time', from: 754 })
    await flushPromises()
    expect(pane.get('[data-sound-left-out]').text()).toContain('the restored backup was made without it')
    expect(pane.get('[data-sound-play]').attributes('disabled')).toBeDefined()
    expect(pane.text()).not.toContain('Draw the sound shape')
    expect(pane.find('[role="slider"]').exists()).toBe(false)
    expect(rows(pane)).toHaveLength(2)
    await press(pane, 'Play from 18:40, The Danica')
    expect(player).toMatchObject({ playing: false, sound: null })
    expect(requests).toEqual([])
  })

  it('leaves another recording alone when a link leads past the end of one that is left out', async () => {
    vi.stubGlobal('prksAlertMessage', vi.fn())
    show({}, { kind: 'time', from: 754 })
    const other = show({ left_out: true }, { kind: 'time', from: 4000 })
    expect(player).toMatchObject({ playing: true, time: 754 })
    await flushPromises()
    expect(other.text()).toContain('Insert time 0:00')
  })

  it('tells a link to a time that the recording does not have', () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    show({}, { kind: 'time', from: 4000 })
    expect(player.time).toBe(0)
    expect(say).toHaveBeenCalledWith('The file is 50:12 long. It starts from the beginning.', '1:06:40 is not in this file')
  })

  it.each([
    [{ duration_ms: 60_000 }, 'the length is known'],
    [{ duration_ms: null }, 'the length comes later'],
  ])('checks the end of a followed span when $1', async (over, _when) => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    for (const [to, told] of [[60, 0], [120, 1]] as const) {
      const pane = show(over, { kind: 'time', from: 30, to })
      if (over.duration_ms === null) FakeAudio.last.know(59.4)
      await nextTick()
      expect([player.time, say.mock.calls.length]).toEqual([told ? 0 : 30, told])
      pane.unmount()
      stop()
    }
  })

  it('remembers a place that was chosen without playing', async () => {
    const saved: [string, number][] = []
    vi.stubGlobal('prksReadingPlaces', { save: (id: string, view: { page: number }) => saved.push([id, view.page]), open: () => null })
    const pane = show()
    const { assetId } = pane.props('sound')
    await position(pane).trigger('keydown', { key: 'PageUp' })
    await press(pane, 'Forward 10 seconds')
    await position(pane).trigger('keydown', { key: 'End' })
    expect(saved).toEqual([[assetId, 61], [assetId, 71], [assetId, 1]])
  })

  it('moves and takes a typed time only when the length is known', async () => {
    readOnly.value = true
    const saved: unknown[] = []
    vi.stubGlobal('prksReadingPlaces', { save: (...place: unknown[]) => saved.push(place), open: () => null })
    const pane = show({ duration_ms: null, bars: null, byte_size: 300 * 1024 * 1024 })
    const forward = () => pane.get<HTMLButtonElement>('[aria-label="Forward 10 seconds"]').element.disabled
    await position(pane).trigger('keydown', { key: 'PageUp' })
    expect([position(pane).attributes('aria-valuenow'), forward(), saved]).toEqual(['0', true, []])
    await press(pane, 'Edit mark Number of ships, 3:12')
    const time = () => pane.get<HTMLInputElement>('[data-mark-time]').element.readOnly
    expect(time()).toBe(true)
    FakeAudio.last.duration = 600
    FakeAudio.last.onloadedmetadata!()
    await flushPromises()
    expect([forward(), time()]).toEqual([false, false])
    await position(pane).trigger('keydown', { key: 'End' })
    expect(position(pane).attributes('aria-valuetext')).toBe('10:00 of 10:00')
    await pane.get('[data-mark-time]').setValue('20:00')
    await pane.get('.sound-marks__form').trigger('submit')
    expect(pane.get('[role="alert"]').text()).toContain('10:00')
    expect(requests).toEqual([])
  })

  it('keeps no place of a file that the player does not know yet', async () => {
    const saved: number[] = []
    vi.stubGlobal('prksReadingPlaces', { save: (_id: string, view: { page: number }) => saved.push(view.page), open: () => null })
    const pane = show({ duration_ms: null, bars: null, byte_size: 300 * 1024 * 1024 })
    await press(pane, 'Play')
    await press(pane, 'Forward 10 seconds')
    await press(pane, 'Pause')
    expect(saved).toEqual([])
    FakeAudio.last.know(600)
    FakeAudio.last.reach(10)
    await press(pane, 'Forward 10 seconds')
    expect(saved).toEqual([21])
  })

  it('leaves another recording alone when the length of a followed link comes late', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    const first = show({ duration_ms: null }, { kind: 'time', from: 4000 })
    await nextTick()
    await press(show(), 'Play from 18:40, The Danica')
    first.props('sound').recording.duration_ms = 60_000
    await nextTick()
    expect(player.time).toBe(1120)
    expect(say).not.toHaveBeenCalled()
  })

  it('keeps a mark at once, then takes its name', async () => {
    const pane = show({ marks: [] })
    await position(pane).trigger('keydown', { key: 'PageUp' })
    await press(pane, 'Add mark')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ method: 'PUT', body: { at_ms: 60_000, name: '', revision: null } })
    expect(requests[0]!.path).toMatch(/\/marks\/MK-[0-9A-F]{32}$/)
    const name = pane.get('[data-mark-name]')
    expect(document.activeElement).toBe(name.element)
    await name.setValue(' The   storm ')
    await pane.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(requests[1]!.body).toEqual({ at_ms: 60_000, name: 'The storm', revision: 1 })
    expect(rows(pane)).toEqual(['1:00The storm'])
    expect((document.activeElement as HTMLElement).dataset.markEdit).toBeTruthy()
  })

  it('moves a mark, and refuses a time that is none', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-time]').setValue('55:00')
    await pane.get('.sound-marks__form').trigger('submit')
    expect(requests).toHaveLength(0)
    expect(pane.get('[role="alert"]').text()).toContain('not later than 50:12')
    await pane.get('[data-mark-time]').setValue('20:00')
    await pane.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(rows(pane)).toEqual(['18:40The Danica', '20:00Number of ships'])
  })

  it('keeps the exact moment when only the name changes', async () => {
    const pane = show({ marks: [mark({ at_ms: 192_640 })] })
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    await pane.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(requests[0]!.body).toEqual({ at_ms: 192_640, name: 'Ships', revision: 1 })
  })

  it('deletes a mark, and Undo brings it back', async () => {
    const pane = show()
    await press(pane, 'Delete mark The Danica, 18:40')
    expect(rows(pane)).toEqual(['3:12Number of ships', 'Deleted: The Danica, 18:40Undo'])
    expect(document.activeElement?.textContent).toContain('Undo')
    await press(pane, 'Undo')
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', body: { at_ms: 1_120_000, name: 'The Danica', revision: null } })
    // An old request for the deleted mark must not reach the new one.
    expect(requests.at(-1)!.path).not.toMatch(/MK-B$/)
    expect(rows(pane)).toEqual(['3:12Number of ships', '18:40The Danica'])
  })

  it('keeps the typed name when somebody else changed the mark first', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Twenty ships')
    answer = () => conflict(kept({ name: 'Thirty ships', revision: 4 }))
    await pane.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(pane.get('[role="alert"]').text()).toContain('changed in another window')
    expect((pane.get('[data-mark-name]').element as HTMLInputElement).value).toBe('Twenty ships')
    answer = (_method, path, body) => json(kept({ id: path.split('/').pop()!, ...body, revision: 5 }))
    await pane.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(requests.at(-1)!.body.revision).toBe(4)
    expect(rows(pane)[0]).toBe('3:12Twenty ships')
  })

  it('sends a name after a conflict only when the user presses Save, with what the other one changed', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Twenty ships')
    answer = () => conflict(kept({ name: 'Theirs', at_ms: 300_000, revision: 4 }))
    await press(pane, 'Save')
    expect((pane.get('[data-mark-time]').element as HTMLInputElement).value).toBe('5:00')
    answer = (_method, path, body) => json(kept({ id: path.split('/').pop()!, ...body, revision: 5 }))
    await press(pane, 'Edit mark The Danica, 18:40')
    await press(pane, 'Add mark')
    expect(requests).toHaveLength(1)
    expect((pane.get('[data-mark-name]').element as HTMLInputElement).value).toBe('Twenty ships')
    // The first name is a change again, because the mark has another one now.
    await pane.get('[data-mark-name]').setValue('Number of ships')
    await press(pane, 'Save')
    expect(requests.at(-1)!.body).toEqual({ at_ms: 300_000, name: 'Number of ships', revision: 4 })
  })

  it('takes no other time while a mark is saved', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    let done = (_: Response) => {}
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { done = resolve }))
    await press(pane, 'Save')
    expect(pane.findAll('button').find((one) => one.text().startsWith('Use '))!.attributes('disabled')).toBe('')
    await pane.get('[data-mark-name]').trigger('keydown', { key: 'Escape' })
    expect((pane.get('[data-mark-name]').element as HTMLInputElement).value).toBe('Ships')
    done(json(kept({ name: 'Ships', revision: 2 })))
    await flushPromises()
    expect(rows(pane)[0]).toBe('3:12Ships')
  })

  it('does not overwrite what another pane saved during the edit', async () => {
    const one = show()
    const two = mount(WorkSoundPane, { props: { workId: 'W-1', title: 'Interview', sound: one.props('sound'), dated: '', permission: '' } })
    for (const pane of [one, two]) await press(pane, 'Edit mark Number of ships, 3:12')
    await two.get('[data-mark-time]').setValue('5:00')
    await two.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    await one.get('[data-mark-name]').setValue('Twenty ships')
    await one.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    expect(requests.map(({ body }) => body.revision)).toEqual([1, 1])
  })

  it('keeps the form of one mark before it opens another one', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    await press(pane, 'Edit mark The Danica, 18:40')
    expect(requests.map(({ body }) => body.name)).toEqual(['Ships'])
    expect((pane.get('[data-mark-name]').element as HTMLInputElement).value).toBe('The Danica')
    await pane.get('[data-mark-time]').setValue('99:00:00')
    await press(pane, 'Edit mark Ships, 3:12')
    expect((pane.get('[data-mark-name]').element as HTMLInputElement).value).toBe('The Danica')
    expect(pane.get('[role="alert"]').text()).toContain('not later than')
  })

  it('opens no other mark while one is saved', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    void pane.get('.sound-marks__form').trigger('submit')
    await nextTick()
    expect(pane.get('[data-mark-edit="MK-B"]').attributes('disabled')).toBeDefined()
    await flushPromises()
    expect(pane.get('[data-mark-edit="MK-B"]').attributes('disabled')).toBeUndefined()
  })

  it('keeps the typed text when another pane deletes the mark, and Save makes a new mark of it', async () => {
    const one = show()
    const two = mount(WorkSoundPane, { props: { workId: 'W-1', title: 'Interview', sound: one.props('sound'), dated: '', permission: '' } })
    await press(one, 'Edit mark Number of ships, 3:12')
    const name = one.get('[data-mark-name]').element as HTMLInputElement
    await one.get('[data-mark-name]').setValue('Ships')
    name.focus()
    await press(two, 'Delete mark Number of ships, 3:12')
    expect(document.activeElement).toBe(name)
    expect(name.value).toBe('Ships')
    expect(one.get('[role="alert"]').text()).toContain('Save keeps your text as a new mark')
    expect(two.findAll('.sound-marks__name').map((each) => each.text())).toEqual(['The Danica', 'Deleted: Number of ships, 3:12'])

    await one.get('.sound-marks__form').trigger('submit')
    await flushPromises()
    const { path, body } = requests.at(-1)!
    expect(path).not.toMatch(/MK-A$/)
    expect(body).toMatchObject({ at_ms: 192_000, name: 'Ships', revision: null })
    expect(rows(one)).toEqual(['3:12Ships', '18:40The Danica'])
  })

  it('closes the form without a change when another pane deletes the mark', async () => {
    const one = show()
    const two = mount(WorkSoundPane, { props: { workId: 'W-1', title: 'Interview', sound: one.props('sound'), dated: '', permission: '' } })
    await press(one, 'Edit mark Number of ships, 3:12')
    await press(two, 'Delete mark Number of ships, 3:12')
    expect(one.find('.sound-marks__form').exists()).toBe(false)
    expect(one.get('[role="alert"]').text()).toBe('This mark was deleted in another window.')
  })

  it('keeps the typed text when Save tells that the mark was deleted elsewhere', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    const usual = answer
    answer = (_method, path) => conflict(dropped(path))
    await press(pane, 'Add mark')
    expect(pane.get('[role="alert"]').text()).toContain('deleted in another window')
    answer = usual
    await press(pane, 'Save')
    expect(rows(pane)).toEqual(['3:12Ships', '18:40The Danica'])
  })

  it('takes away a mark that is gone', async () => {
    const pane = show()
    answer = (_method, path) => conflict(dropped(path))
    await press(pane, 'Delete mark The Danica, 18:40')
    expect(rows(pane)).toEqual(['3:12Number of ships'])
    expect(pane.get('[role="alert"]').text()).toContain('deleted in another window')
  })

  it('tries again with the same mark after a failure', async () => {
    const pane = show({ marks: [] })
    answer = () => { throw new TypeError('Failed to fetch') }
    await press(pane, 'Add mark')
    expect(pane.get('[role="alert"]').text()).toContain('not saved')
    answer = (_method, path, body) => json(kept({ id: path.split('/').pop()!, ...body, revision: 1 }))
    await position(pane).trigger('keydown', { key: 'PageUp' })
    await press(pane, 'Retry')
    expect(new Set(requests.map(({ path }) => path)).size).toBe(1)
    expect(requests.at(-1)!.body.at_ms).toBe(0)
    expect(pane.find('[role="alert"]').exists()).toBe(false)
  })

  it('shows what the people in it allow, and nothing when nobody wrote it', async () => {
    const pane = show()
    expect(pane.find('[data-sound-permission]').exists()).toBe(false)
    await pane.setProps({ permission: 'Only without the name' })
    expect(pane.get('[data-sound-permission]').text()).toBe('May I quote this? Only without the name')
  })

  it('keeps each mark that was not saved until it is sent again or taken away', async () => {
    const pane = show()
    const usual = answer
    answer = () => json({}, 500)
    await press(pane, 'Add mark')
    await position(pane).trigger('keydown', { key: 'PageUp' })
    await press(pane, 'Add mark')
    answer = usual
    await press(pane, 'Edit mark Number of ships, 3:12')
    await press(pane, 'Cancel')
    await press(pane, 'Delete mark The Danica, 18:40')
    const waiting = () => rows(pane).filter((row) => row.startsWith('Not saved'))
    expect(waiting()).toEqual(['Not saved: 0:00Retry', 'Not saved: 1:00Retry'])
    await press(pane, 'Delete mark No name, 0:00')
    expect(waiting()).toEqual(['Not saved: 1:00Retry'])
    await press(pane, 'Retry')
    expect(requests.at(-1)).toMatchObject({ path: requests[1]!.path, body: { at_ms: 60_000, revision: null } })
    expect(waiting()).toEqual([])
    expect(held.map(({ at_ms }) => at_ms)).toEqual([60_000, 192_000])
  })

  it('does not offer a mark again that was seen on the server and then deleted', async () => {
    const pane = show({ marks: [] })
    const { workId, recording } = pane.props('sound')
    answer = (_method, path, body) => { kept({ id: path.split('/').pop()!, at_ms: Number(body.at_ms) }); return json({}, 500) }
    await press(pane, 'Add mark')
    expect(rows(pane)).toEqual(['Not saved: 0:00Retry'])
    takeState({ workId, recording }, state())
    await nextTick()
    expect(rows(pane)).toHaveLength(1)
    held = []
    takeState({ workId, recording }, state())
    await nextTick()
    expect(rows(pane)).toEqual([])
  })

  it('does not offer to send a new mark again that was deleted meanwhile', async () => {
    const pane = show({ marks: [] })
    answer = () => json({ error: 'Lost.' }, 500)
    await press(pane, 'Add mark')
    answer = (_method, path) => conflict(dropped(path))
    await press(pane, 'Retry')
    expect(pane.findAll('button').map((button) => button.text())).not.toContain('Retry')
    expect(rows(pane)).toEqual([])
  })

  it('keeps a change when an older copy of the file arrives after it', async () => {
    const drop = window.prksOfflineMarkEntityChanged = vi.fn()
    const pane = show()
    const { recording } = pane.props('sound')
    const older = { id: 'W-1', recording: { ...recording, marks: [...recording.marks] } }
    await press(pane, 'Delete mark The Danica, 18:40')
    expect(drop).toHaveBeenCalledWith('work', 'W-1', { refill: true })
    soundOfWork(older)
    expect(recording.marks.map(({ id }) => id)).toEqual(['MK-A'])
    soundOfWork({ ...older, recording: { ...older.recording, marks: [], changed: ++time } })
    expect(recording.marks).toEqual([])
    delete window.prksOfflineMarkEntityChanged
  })

  it('shows the marks of a restored backup, although they are older', async () => {
    const pane = show()
    const { recording } = pane.props('sound')
    const backup = { id: 'W-1', recording: { ...recording, marks: [...recording.marks] } }
    await press(pane, 'Delete mark The Danica, 18:40')
    soundOfWork(backup)
    scope.tell('role')
    expect(recording.marks).toHaveLength(1)
    scope.tell('epoch')
    expect(recording.marks).toHaveLength(2)
    soundOfWork({ ...backup, recording: { ...backup.recording, marks: [], changed: 1 } })
    expect(recording.marks).toEqual([])
  })

  it('never puts a mark of an older answer over a newer one', async () => {
    const pane = show()
    await press(pane, 'Edit mark Number of ships, 3:12')
    await pane.get('[data-mark-name]').setValue('Ships')
    let done = (_: Response) => {}
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { done = resolve }))
    await press(pane, 'Save')
    const late = json(kept({ name: 'Ships', revision: 2 }))
    const { recording } = pane.props('sound')
    soundOfWork({ id: 'W-1', recording: { ...recording, ...dropped('/MK-A') } })
    done(late)
    await flushPromises()
    expect(rows(pane)).toEqual(['18:40The Danica'])
  })

  it('asks before the pane drops a changed mark, or a new one that was not kept', async () => {
    const owner = { tabId: 'main' }
    const pane = show({}, null, owner)
    const confirm = window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    await press(pane, 'Edit mark Number of ships, 3:12')
    expect(await assessDetailEditLeave(owner)).toBeNull()
    await pane.get('[data-mark-name]').setValue('Twenty ships')
    expect(pageLeaveGuard().held()).toEqual(['detail-edit:main'])
    expect(await assessDetailEditLeave(owner)).toMatchObject({ status: 'rejected-unsaved-edit' })
    expect(confirm).toHaveBeenCalledWith({ message: 'Your changes to the mark will be discarded.' })
    await press(pane, 'Cancel')
    expect(pageLeaveGuard().held()).toEqual([])
    answer = () => json({}, 500)
    await press(pane, 'Add mark')
    expect(await assessDetailEditLeave(owner)).toMatchObject({ status: 'rejected-unsaved-edit' })
    pane.unmount()
    expect([await assessDetailEditLeave(owner), pageLeaveGuard().held()]).toEqual([null, []])
    delete window.prksConfirmUnsavedRouteLeave
  })

  it('asks before the pane drops a new mark that is on its way', async () => {
    const owner = { tabId: 'main' }
    const pane = show({ marks: [] }, null, owner)
    window.prksConfirmUnsavedRouteLeave = vi.fn(async () => false)
    let fail!: (error: Error) => void
    vi.stubGlobal('fetch', () => new Promise<Response>((_resolve, reject) => { fail = reject }))
    await press(pane, 'Add mark')
    expect(pageLeaveGuard().held()).toEqual(['detail-edit:main'])
    expect(await assessDetailEditLeave(owner)).toMatchObject({ status: 'rejected-unsaved-edit' })
    fail(new TypeError('Failed to fetch'))
    await flushPromises()
    expect(rows(pane)).toEqual(['Not saved: 0:00Retry'])
    delete window.prksConfirmUnsavedRouteLeave
  })

  it('shows the same marks in two panes', async () => {
    const one = show()
    const sound = one.props('sound')
    const two = mount(WorkSoundPane, { props: { workId: 'W-1', title: 'Interview', sound, dated: '', permission: '' } })
    await press(one, 'Delete mark The Danica, 18:40')
    expect(two.findAll('.sound-marks__row')).toHaveLength(1)
  })

  it('reads nothing for a Reader, and asks before it reads a large file', async () => {
    readOnly.value = true
    expect(show({ duration_ms: null, bars: null }).text()).not.toContain('Reading the sound shape')
    readOnly.value = false
    const large = show({ duration_ms: null, bars: null, byte_size: 300 * 1024 * 1024 })
    await flushPromises()
    expect(large.text()).toContain('Draw the sound shape')
    expect(requests).toEqual([])
  })
})

describe('the row Now playing', () => {
  it('comes when the page of the recording is out of sight', async () => {
    const pane = show()
    const row = mount(NowPlaying)
    await press(pane, 'Play')
    FakeAudio.last.know(3012)
    expect(row.text()).toBe('')
    resize(0)
    await nextTick()
    expect(row.get('a').attributes('href')).toBe('#/works/W-1')
    expect(row.get('a').attributes('data-prks-place')).toBe(`file=${pane.props('sound').assetId}`)
    expect(row.text()).toContain('0:00 / 50:12')
    resize(600)
    await nextTick()
    expect(row.text()).toBe('')
    pane.unmount()
    await nextTick()
    await row.findAll('button')[0]!.trigger('click')
    expect(player.playing).toBe(false)
    await row.findAll('button')[1]!.trigger('click')
    expect(player.sound).toBe(null)
    expect(row.text()).toBe('')
  })
})
