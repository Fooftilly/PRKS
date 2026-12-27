import '../../../../frontend/js/research-links.js'
import { createApp, nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import PickerChoices from './PickerChoices.vue'
import { flush } from './test-support/page'

const rows = Array.from({ length: 6 }, (_, i) => ({
  label: 'Site ' + i,
  actions: [{ label: 'Related', select: vi.fn() }],
}))

const host = document.createElement('div')
let dispose: () => void
function mount(load: () => Promise<{ rows: typeof rows }>) {
  document.body.appendChild(host)
  const app = createApp(PickerChoices, { label: 'Choose question', parent: 'Coast', load })
  app.mount(host)
  dispose = () => app.unmount()
  return host.querySelector('button')!
}

afterEach(() => {
  dispose()
  host.remove()
})

it('clears an unmatched filter, then returns to the project without choosing a role', async () => {
  const trigger = mount(async () => ({ rows }))
  trigger.click()
  await flush()
  const field = host.querySelector('input')!
  field.value = 'unknown'
  field.dispatchEvent(new Event('input'))
  await nextTick()
  expect(host.textContent).toContain('No results found')
  host.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click()
  await nextTick()
  expect(document.activeElement).toBe(field)
  expect(host.querySelectorAll('.choice-row')).toHaveLength(6)
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await flush()
  expect(document.activeElement).toBe(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(rows.every(row => !row.actions[0].select.mock.calls.length)).toBe(true)
})

it('retries a failed read in place and drops the old filter when reopening a shorter list', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: rows.slice(0, 1) })
  const trigger = mount(load)
  trigger.click()
  await flush()
  expect(host.querySelector('[role="alert"]')).toBeTruthy()
  host.querySelector<HTMLButtonElement>('.choice-retry button')!.click()
  await flush()
  expect(document.activeElement).toBe(trigger)
  const field = host.querySelector('input')!
  field.value = 'Site 5'
  field.dispatchEvent(new Event('input'))
  await nextTick()
  expect(host.querySelectorAll('.choice-row')).toHaveLength(1)
  trigger.click()
  await flush()
  trigger.click()
  await flush()
  expect(host.querySelector('input')).toBeNull()
  expect(host.textContent).toContain('Site 0')
})

it('filters by name key and announces through one status that stays mounted', async () => {
  const named = [...rows, { label: 'Straße', actions: [{ label: 'Related', select: vi.fn() }] }]
  mount(async () => ({ rows: named }))
  host.querySelector('button')!.click()
  await flush()
  const status = host.querySelector('[role="status"]')!
  expect(status.textContent).toBe('')
  const field = host.querySelector('input')!
  field.value = 'STRASSE'
  field.dispatchEvent(new Event('input'))
  await nextTick()
  expect([...host.querySelectorAll('.choice-row strong')].map((row) => row.textContent)).toEqual(['Straße'])
  field.value = 'unknown'
  field.dispatchEvent(new Event('input'))
  await nextTick()
  expect(host.querySelector('[role="status"]')).toBe(status)
  expect(status.textContent).toBe('No results found')
})

it('lists the name spelled as typed first', async () => {
  const names = ['Škola', 'Skola'].map((label) => ({ label, actions: [{ label: 'Related', select: vi.fn() }] }))
  mount(async () => ({ rows: [...names, ...rows] })).click()
  await flush()
  const field = host.querySelector('input')!
  const shown = async (typed: string) => {
    field.value = typed
    field.dispatchEvent(new Event('input'))
    await nextTick()
    return [...host.querySelectorAll('.choice-row')].map((row) => /[SŠ]kola/.exec(row.textContent ?? '')?.[0])
  }
  expect(await shown('skola')).toEqual(['Skola', 'Škola'])
  expect(await shown('škola')).toEqual(['Škola', 'Skola'])
})
