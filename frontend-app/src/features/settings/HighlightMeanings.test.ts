import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerHighlightMeanings, type HighlightMeaning } from '../work/highlight-meanings'
import HighlightMeanings from './HighlightMeanings.vue'

const LIST: HighlightMeaning[] = [
  { id: 'claim', name: '', icon: 'flag', color: '#ffcd45' },
  { id: 'evidence', name: '', icon: 'check', color: '#86efac' },
]

let saved: HighlightMeaning[][]
let patch: (list: HighlightMeaning[]) => Promise<unknown>
let stop: () => void

enableAutoUnmount(afterEach)

beforeEach(async () => {
  vi.useFakeTimers()
  saved = []
  patch = async (list) => ({ highlight_meanings: list })
  vi.stubGlobal('prksBrowserScope', { current: () => ({ key: 'a' }), resolve: async () => null })
  vi.stubGlobal('prksLoadAppSettings', async () => ({ highlight_meanings: LIST }))
  vi.stubGlobal('prksPatchAppSettings', async (body: { highlight_meanings: HighlightMeaning[] }) => {
    saved.push(body.highlight_meanings)
    return patch(body.highlight_meanings)
  })
  stop = registerHighlightMeanings(window)
  await flushPromises()
})

afterEach(() => {
  stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

const open = (owns = true) => mount(HighlightMeanings, { props: { owns }, attachTo: document.body })
const settle = async () => {
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()
}
const button = (page: ReturnType<typeof open>, label: string) =>
  page.findAll('button').find((found) => found.attributes('aria-label') === label || found.text() === label)!

describe('Highlight colors in Settings', () => {
  it('shows only the names to a person who does not own the Library', () => {
    const page = open(false)
    expect(page.findAll('li').map((row) => row.text())).toEqual(['Claim', 'Evidence'])
    expect(page.find('input, button').exists()).toBe(false)
  })

  it('saves a name once after typing, and a standard name as no name', async () => {
    const page = open()
    const name = page.get('input[type=text]')
    await name.setValue('The')
    await name.setValue(' Thesis ')
    await settle()
    expect(saved.at(-1)![0]!.name).toBe('Thesis')
    const before = saved.length
    await name.setValue('Claim')
    await settle()
    expect(saved.length).toBeLessThanOrEqual(before + 1)
    expect(saved.at(-1)![0]!.name).toBe('')
  })

  it('does not offer a color that is in use', async () => {
    const page = open()
    await button(page, 'Color and icon of Claim').trigger('click')
    const color = (label: string) => page.get<HTMLInputElement>(`li:first-child input[aria-label="${label}"]`)
    expect(color('Green (in use)').element.disabled).toBe(true)
    await color('Teal').setValue()
    await page.get('li:first-child input[value=star]').setValue()
    await settle()
    expect(saved.at(-1)![0]).toMatchObject({ color: '#5eead4', icon: 'star' })
  })

  it('saves an added color when it has a name, up to eight', async () => {
    const page = open()
    await button(page, 'Add a color').trigger('click')
    await settle()
    expect(saved).toEqual([])
    expect(document.activeElement).toBe(page.get('li:last-child input[type=text]').element)
    await page.get('li:last-child input[type=text]').setValue('Method')
    await settle()
    expect(saved.at(-1)![2]).toMatchObject({ name: 'Method' })
    for (let row = 3; row < 8; row += 1) await button(page, 'Add a color').trigger('click')
    expect(page.findAll('li')).toHaveLength(8)
    expect(button(page, 'Add a color')).toBeUndefined()
    expect(new Set(page.findAll<HTMLInputElement>('input[type=radio]:checked').map(({ element }) => element.value).filter((value) => value.startsWith('#'))).size).toBe(8)
  })

  it('brings a removed color back, with a free color when its own is used now', async () => {
    const page = open()
    await button(page, 'Remove Claim').trigger('click')
    await settle()
    expect(saved.at(-1)!.map(({ id }) => id)).toEqual(['evidence'])
    await page.get('li input[value="#ffcd45"]').setValue()
    await button(page, 'Undo').trigger('click')
    await settle()
    expect(saved.at(-1)!.map(({ id }) => id)).toEqual(['claim', 'evidence'])
    expect(new Set(saved.at(-1)!.map(({ color }) => color)).size).toBe(2)
  })

  it('keeps what was typed when a save fails, and tries again on request', async () => {
    const page = open()
    patch = async () => { throw new TypeError('offline') }
    await page.get('input[type=text]').setValue('Thesis')
    await settle()
    expect(page.get('[role=status]').text()).toContain('Retry')
    expect(page.get<HTMLInputElement>('input[type=text]').element.value).toBe('Thesis')
    patch = async (list) => ({ highlight_meanings: list })
    await page.get('[role=status] button').trigger('click')
    await settle()
    expect(saved.at(-1)![0]!.name).toBe('Thesis')
    expect(page.get('[role=status]').text()).toContain('saved')
  })

  it('lets an owner change nothing until the server gave the list', async () => {
    stop()
    let answer: () => Promise<unknown> = async () => ({})
    vi.stubGlobal('prksBrowserScope', { current: () => ({ key: 'other' }), resolve: async () => null })
    vi.stubGlobal('prksLoadAppSettings', () => answer())
    stop = registerHighlightMeanings(window)
    const page = open()
    await flushPromises()
    expect(page.findAll('li')).toHaveLength(2)
    expect(page.find('input').exists()).toBe(false)
    expect(page.get('[role=status]').text()).toContain('could not be loaded')
    answer = async () => ({ highlight_meanings: [...LIST, { id: 'own', name: 'Method', icon: 'star', color: '#5eead4' }] })
    await button(page, 'Retry').trigger('click')
    await flushPromises()
    expect(page.findAll('input[type=text]')).toHaveLength(3)
    expect(document.activeElement).toBe(page.get('li button').element)
    expect(saved).toEqual([])
  })

  it('saves what was typed last when Settings closes', async () => {
    const page = open()
    await page.get('input[type=text]').setValue('Thesis')
    page.unmount()
    await flushPromises()
    expect(saved.at(-1)![0]!.name).toBe('Thesis')
  })
})
