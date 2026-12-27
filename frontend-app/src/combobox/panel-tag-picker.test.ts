import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import '../../../frontend/js/research-links.js'
import uiSource from '../../../frontend/js/ui.js?raw'

type Tag = { id: string; name: string }
type Owner = {
  active: () => boolean
  choices: () => Promise<{ catalog: Tag[]; assigned: Set<string> }>
  blocked: (id: string) => boolean
  pick: (id: string) => void
  create: (name: string) => void
}
type Bind = (input: HTMLInputElement, results: HTMLElement, owner: Owner) => () => void

const CATALOG: Tag[] = [
  { id: 'survey', name: 'Annual marsh survey' },
  { id: 'birds', name: 'Marsh birds' },
]

beforeAll(async () => {
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => (id: string) => unknown
  }
  createRequire(import.meta.url)('../../../frontend/js/combobox-keys.js')
  window.eval(uiSource)
})

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

function key(input: HTMLInputElement, name: string): void {
  input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

/** Each catalogue read waits until the test releases it. */
function picker() {
  document.body.innerHTML = `
    <div class="tag-add-shell"><input type="text"><button type="button" class="tag-add-shell__clear"></button></div>
    <div class="combobox-results combobox-results--tag-panel hidden"></div>`
  const input = document.querySelector('input')!
  const clear = document.querySelector<HTMLButtonElement>('.tag-add-shell__clear')!
  const results = document.querySelector<HTMLElement>('.combobox-results')!
  const reads: Array<() => void> = []
  const picked: string[] = []
  const owner: Owner = {
    active: () => true,
    choices: () => new Promise(resolve => reads.push(() => resolve({ catalog: CATALOG, assigned: new Set(['birds']) }))),
    blocked: () => false,
    pick: id => { picked.push(id) },
    create: name => { picked.push('create:' + name) },
  }
  const bind = (window as unknown as { prksBindPanelTagPicker: Bind }).prksBindPanelTagPicker
  bind(input, results, owner)
  const release = async () => {
    reads.splice(0).forEach(done => done())
    await settle()
  }
  const open = () => results.classList.contains('is-open')
  return { input, clear, results, picked, release, open }
}

describe('panel tag choices', () => {
  it('finds accented names and offers a spelling no tag has yet', () => {
    const { prksPanelTagChoices } = window as unknown as {
      prksPanelTagChoices: (catalog: Tag[], assigned: Set<string>, query: string) => { matches: Tag[]; create: boolean }
    }
    const catalog = ['Skolastika', 'Škola', 'Skola'].map(name => ({ id: name, name }))
    const choices = (query: string, rows = catalog, assigned: string[] = []) => {
      const { matches, create } = prksPanelTagChoices(rows, new Set(assigned), query)
      return [create, ...matches.map(tag => tag.name)]
    }
    expect(choices('skola')).toEqual([false, 'Skola', 'Škola', 'Skolastika'])
    expect(choices('skola', catalog.slice(0, 2))).toEqual([true, 'Škola', 'Skolastika'])
    expect(choices('skola', catalog.slice(0, 2), ['Škola', 'Skolastika'])).toEqual([true, 'Škola'])
    expect(choices('škola', catalog, ['Škola'])).toEqual([false, 'Škola', 'Skola', 'Skolastika'])
  })
})

describe('panel tag picker keyboard choice', () => {
  it('Clear after an ArrowDown on a disabled match does not pick the first tag on Enter', async () => {
    const box = picker()
    box.input.focus()
    box.input.value = 'Marsh birds'
    box.input.dispatchEvent(new Event('input', { bubbles: true }))
    await box.release()
    expect(box.open()).toBe(true)
    key(box.input, 'ArrowDown')
    box.clear.click()
    await box.release()
    expect(box.input.value).toBe('')
    expect(box.results.querySelector('.result-item--active')).toBeNull()
    key(box.input, 'Enter')
    expect(box.picked).toEqual([])
  })

  it('an ArrowDown on a loading list does not survive blur and refocus', async () => {
    const box = picker()
    box.input.focus()
    key(box.input, 'ArrowDown')
    box.input.blur()
    box.input.focus()
    await box.release()
    expect(box.open()).toBe(true)
    expect(box.results.querySelector('.result-item--active')).toBeNull()
    key(box.input, 'Enter')
    expect(box.picked).toEqual([])
  })

  it('an ArrowDown pressed while an escaped list still collapses highlights the reopened list', async () => {
    const box = picker()
    box.input.focus()
    box.input.value = 'marsh'
    box.input.dispatchEvent(new Event('input', { bubbles: true }))
    await box.release()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    key(box.input, 'Escape')
    await Promise.resolve()
    expect(box.open()).toBe(false)
    key(box.input, 'ArrowDown')
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    await box.release()
    expect(box.open()).toBe(true)
    expect(box.results.querySelector('.result-item--active')?.textContent).toBe('Annual marsh survey')
  })

  it('Escape while the list loads keeps it closed', async () => {
    const box = picker()
    box.input.focus()
    key(box.input, 'ArrowDown')
    key(box.input, 'Escape')
    await box.release()
    expect(box.open()).toBe(false)
    key(box.input, 'Enter')
    expect(box.picked).toEqual([])
  })
})
