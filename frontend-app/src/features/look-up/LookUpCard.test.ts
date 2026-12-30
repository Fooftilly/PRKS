import '../../../../frontend/js/research-links.js'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DictionaryEntry, LookedUpWord } from '../../api/dictionaries'
import { settingsActiveCategory } from '../settings/navigation'
import { lookUps, registerLookUpBridge } from './cards'
import LookUpCard from './LookUpCard.vue'
import LookUpCards from './LookUpCards.vue'

enableAutoUnmount(afterEach)

const entry = (word: string, senses: string[], more: Partial<DictionaryEntry> = {}): DictionaryEntry =>
  ({ language: 'en', word, kind: 'noun', sound: null, senses, translations: [], ...more })
const answer = (more: Partial<LookedUpWord>): LookedUpWord =>
  ({ word: 'causes', entries: [], nearest: [], dictionaries: ['en'], files: 0, ...more })

let answers: Array<LookedUpWord | Error | number>
let asked: string[]
let askedFor: (string | null)[]
let online: (state: string) => void

beforeEach(() => {
  asked = []
  answers = []
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const query = new URL(path, 'https://prks.test').searchParams
    asked.push(query.get('text') ?? '')
    askedFor = [query.get('work'), query.get('app')]
    const next = answers.shift()
    if (next instanceof Error) throw next
    return typeof next === 'number'
      ? new Response(JSON.stringify({ error: 'x' }), { status: next })
      : new Response(JSON.stringify(next))
  }))
  window.fetchConcepts = async () => [{ id: 'C-0', name: 'Causé', aliases: [] }, { id: 'C-1', name: 'Causation', aliases: ['Cause'] }]
  window.prksBrowserScope = { role: () => 'owner' }
  window.prksOfflineRuntimeState = () => 'online'
  window.prksOfflineRuntimeSubscribe = (listener) => {
    online = listener
    return () => undefined
  }
  window.openModal = vi.fn()
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const name of ['fetchConcepts', 'prksBrowserScope', 'prksLibraryReadOnly', 'prksCreateConceptFlow',
    'prksOfflineRuntimeState', 'prksOfflineRuntimeSubscribe', 'openModal'] as const) delete window[name]
  settingsActiveCategory.value = 'general'
  document.body.innerHTML = ''
})

async function card(word = 'causes', ...next: typeof answers) {
  answers.push(...next)
  const wrapper = mount(LookUpCard, { props: { word, tabId: 'main', workId: 'W-1' }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('LookUpCard', () => {
  it('shows the basic form, what differs in the next entries, and the Concept that names the word', async () => {
    const wrapper = await card('causes', answer({
      files: 3,
      entries: [
        entry('cause', ['A source.'], { sound: '/kɔːz/', translations: ['uzrok', 'razlog'] }),
        entry('cause', ['a', 'b', 'c', 'd'], { kind: 'verb' }),
        entry('causes', ['Plural.']),
      ],
    }))
    expect(document.activeElement).toBe(wrapper.element)
    expect(wrapper.get('.prks-look-up__title').text().replace(/\s+/g, ' ')).toBe('cause/kɔːz/ · noun')
    expect(wrapper.get('.prks-look-up__translations').text()).toBe('uzrok, razlog')
    expect(wrapper.findAll('li').map((each) => each.text())).toEqual(['a', 'b', 'c'])
    expect(wrapper.text()).not.toContain('Plural.')
    expect(wrapper.findAll('a').map((each) => [each.text(), each.attributes('href')])).toEqual([
      ['In this Library: 3 files', '#/search?any=1&q=causes'],
      ['Concept: Causation', '#/concepts/C-1'],
    ])
    await wrapper.findAll('button').find((each) => each.text() === '1 more entry')!.trigger('click')
    expect(wrapper.findAll('li')).toHaveLength(4)
    expect(wrapper.text()).toContain('Plural.')
  })

  it('knows a Concept by the name rule of the server', async () => {
    window.fetchConcepts = async () => [{ id: 'C-3', name: 'Straße', aliases: [] }]
    const wrapper = await card('STRASSE', answer({ entries: [] }))
    expect(wrapper.get('a[href="#/concepts/C-3"]').text()).toBe('Concept: Straße')
  })

  it('creates a Concept with the basic form and stays at the word', async () => {
    window.fetchConcepts = async () => []
    const flow = vi.fn(async (name?: string, owner?: { open?: (hash: string) => void }) => {
      owner?.open?.('#/concepts/C-2')
      return { id: 'C-2', name }
    })
    window.prksCreateConceptFlow = flow
    const wrapper = await card('causes', answer({ entries: [entry('cause', ['A source.'])] }))
    await wrapper.get('[aria-label="New Concept “cause”"]').trigger('click')
    await flushPromises()
    expect(flow.mock.calls[0][0]).toBe('cause')
    expect(wrapper.get('a[href="#/concepts/C-2"]').text()).toBe('Concept: cause')
  })

  it('offers the nearest words for a word without an entry', async () => {
    const wrapper = await card('uzročni', answer({ word: 'uzročni', nearest: [{ language: 'sh', word: 'uzročan' }] }),
      answer({ word: 'uzročan', entries: [entry('uzročan', ['causal'], { language: 'sh', kind: 'adjective' })] }))
    expect(wrapper.text()).toContain('No entry for “uzročni”.')
    expect(wrapper.text()).not.toContain('Wiktionary')
    await wrapper.findAll('button').find((each) => each.text() === 'uzročan')!.trigger('click')
    await flushPromises()
    expect(asked).toEqual(['uzročni', 'uzročan'])
    expect(askedFor).toEqual(['W-1', 'en'])
    expect(wrapper.text()).toContain('causal')
  })

  it('leads the owner to Settings without a dictionary, and tells another member whom to ask', async () => {
    const none = answer({ dictionaries: [] })
    const owner = await card('causes', none)
    await owner.findAll('button').find((each) => each.text() === 'Get a dictionary')!.trigger('click')
    expect(settingsActiveCategory.value).toBe('reading')
    expect(window.openModal).toHaveBeenCalledWith('settings-modal')

    window.prksBrowserScope = { role: () => 'reader' }
    window.prksLibraryReadOnly = () => true
    const reader = await card('causes', none)
    expect(reader.text()).toContain('The owner of the Library can download one in Settings.')
    expect(reader.findAll('button').map((each) => each.attributes('title'))).toEqual(['Close'])
  })

  it('names a lost connection and asks again when it returns', async () => {
    const wrapper = await card('causes', new TypeError('offline'), 500, answer({ entries: [entry('cause', ['A source.'])] }))
    expect(wrapper.text()).toContain('Looking up a word needs a connection to PRKS.')
    online('offline')
    online('online')
    await flushPromises()
    expect(wrapper.text()).toContain('PRKS could not look this word up.')
    await wrapper.findAll('button').find((each) => each.text() === 'Try again')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('A source.')
  })
})

describe('the bridge to the PDF reader', () => {
  it('fills the element of each reader and empties it again', async () => {
    registerLookUpBridge(window)
    mount(LookUpCards)
    answers.push(answer({}), answer({}))
    const places = [document.createElement('div'), document.createElement('div')]
    document.body.append(...places)
    const close = vi.fn()
    const empty = places.map((element) => window.prksOpenLookUp!({ word: 'causes', element, tabId: 'main', workId: 'W-1', close }))
    await flushPromises()
    expect(places.map((place) => place.querySelectorAll('.prks-look-up').length)).toEqual([1, 1])
    places[1].querySelector<HTMLElement>('[title="Close"]')!.click()
    expect(close).toHaveBeenCalledTimes(1)
    empty[1]()
    await flushPromises()
    expect(places.map((place) => place.querySelectorAll('.prks-look-up').length)).toEqual([1, 0])
    empty[0]()
    expect(lookUps.value).toEqual([])
  })
})
