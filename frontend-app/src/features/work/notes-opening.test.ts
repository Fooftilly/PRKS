import { nextTick } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountWorkDetail } from './detail-lifecycle'
import { failWorkResearchNotes, presentWorkResearchNotes, readyWorkResearchNotes, resetWorkResearchNotesForTests } from './research-note-session'

const g = globalThis as Record<string, unknown>
const stubbed = ['prksPresentVueRoute', 'prksInferWorkSourceKind', 'prksResearchNotesTextForWork', 'prksEnsureWorkNotesBase', 'prksStartNotesEditor']

beforeEach(() => { vi.useFakeTimers() })

afterEach(() => {
  resetWorkResearchNotesForTests()
  for (const name of stubbed) delete g[name]
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function pane() {
  const root = document.createElement('div')
  root.innerHTML = '<div class="work-workspace" data-work-id="w1"><div data-prks-role="work-research-notes-anchor"></div></div>'
  document.body.append(root)
  const focus = vi.fn()
  const ctx = {
    tabId: 'main',
    generation: 1,
    ui: {},
    root,
    isCurrent: () => true,
    setEntity() {},
    getEntity: () => ({ id: 'w1' }),
    getResource: (name: string) => (name === 'workNotes' ? { workId: 'w1', editor: { codemirror: { focus, getValue: () => 'Text', on() {}, off() {} } } } : undefined),
  }
  const part = (role: string) => root.querySelector<HTMLElement>(`[data-prks-role="${role}"]`)
  return { root, ctx, focus, part, field: () => part('research-notes-editor') as HTMLTextAreaElement }
}

it('takes no text before the editor is there, and shows the picture only when opening is slow', async () => {
  const { root, ctx, part, field } = pane()
  presentWorkResearchNotes(ctx, { id: 'w1' })
  expect(field().readOnly).toBe(true)
  expect(field().value).toBe('')
  const label = part('work-notes-opening')!.querySelector('[role="status"]')!
  expect(label.textContent).toBe('')
  expect(root.querySelector('.notes-opening__picture')).toBeNull()
  vi.advanceTimersByTime(300)
  await nextTick()
  expect(label.textContent).toBe('Opening your note…')
  expect(root.querySelector('.notes-opening__picture')?.getAttribute('aria-hidden')).toBe('true')

  let atStart: unknown = null
  await readyWorkResearchNotes(ctx, 'From the server', () => {
    atStart = [part('work-notes-opening'), field().readOnly, field().value]
  })
  expect(atStart).toEqual([null, false, 'From the server'])
})

it.each([true, false])('gives the editor the focus only after a click into the note (%s)', async (clicked) => {
  const { ctx, focus, field } = pane()
  presentWorkResearchNotes(ctx, { id: 'w1' })
  if (clicked) field().focus()
  await readyWorkResearchNotes(ctx, '', () => {})
  expect(focus).toHaveBeenCalledTimes(clicked ? 1 : 0)
})

it('shows a note that failed to open for reading, and opens it on Try again', async () => {
  const { root, ctx, focus, part, field } = pane()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  g.prksInferWorkSourceKind = () => 'none'
  g.prksPresentVueRoute = (_ctx: unknown, _host: unknown, _name: string, fields: { attach: () => void }) => fields.attach()
  g.prksResearchNotesTextForWork = () => '# Shore <b>notes</b>'
  g.prksEnsureWorkNotesBase = vi.fn().mockRejectedValueOnce(new Error('storage')).mockResolvedValue(undefined)
  g.prksStartNotesEditor = vi.fn()
  await mountWorkDetail(ctx, root, { id: 'w1' }, { generation: 1, sourcePrepared: true, workId: 'w1' })
  await vi.advanceTimersByTimeAsync(200)

  expect(g.prksStartNotesEditor).not.toHaveBeenCalled()
  expect(part('work-notes-readonly')?.textContent).toBe('# Shore <b>notes</b>')
  expect(field().style.display).toBe('none')
  part('work-notes-opening')!.querySelector('button')!.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(g.prksStartNotesEditor).toHaveBeenCalledTimes(1)
  expect(part('work-notes-opening')).toBeNull()
  expect(field().value).toBe('# Shore <b>notes</b>')
  expect(focus).toHaveBeenCalledTimes(1)
})

it('waits again before the picture shows after Try again', async () => {
  const { root, ctx, part } = pane()
  presentWorkResearchNotes(ctx, { id: 'w1' })
  await vi.advanceTimersByTimeAsync(300)
  expect(root.querySelector('.notes-opening__picture')).not.toBeNull()
  failWorkResearchNotes(ctx, 'Text', () => {})
  await nextTick()
  part('work-notes-opening')!.querySelector('button')!.click()
  await vi.advanceTimersByTimeAsync(299)
  expect(root.querySelector('.notes-opening__picture')).toBeNull()
  await vi.advanceTimersByTimeAsync(1)
  expect(root.querySelector('.notes-opening__picture')).not.toBeNull()
})

it.each(['opening', 'failed'])('takes the pane down with its tab while the note is %s', async (phase) => {
  const { root, ctx, part } = pane()
  const cleanups: (() => void)[] = []
  const owner = { ...ctx, registerCleanup: (fn: () => void) => { cleanups.push(fn) } }
  presentWorkResearchNotes(owner, { id: 'w1' })
  if (phase === 'failed') failWorkResearchNotes(owner, 'Text', () => {})
  await nextTick()
  expect(part('work-notes-opening')).not.toBeNull()
  for (const fn of cleanups) fn()
  expect(root.querySelector('.work-notes-pane')).toBeNull()
  expect(await readyWorkResearchNotes(owner, '', () => {})).toBe(false)
})
