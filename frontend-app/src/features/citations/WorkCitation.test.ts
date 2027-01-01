import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { formatCitations } = vi.hoisted(() => ({ formatCitations: vi.fn(async (_items: unknown[], style: string) => ({
  entries: [{ html: `<i>${style}</i>`, text: style, runs: [{ text: `Cited in ${style}`, italic: false }] }],
  html: '',
  text: '',
})) }))

vi.mock('../../api/citations', () => ({
  fetchCslItems: vi.fn(async () => ({ items: [{ id: 'W-1', type: 'book', title: 'T' }], missing: [] })),
}))
vi.mock('./engine', () => ({ formatCitations }))
vi.mock('./export', () => ({ copyRichText: vi.fn(async () => true) }))

import { copyRichText } from './export'
import { PrksApiError } from '../../api/http'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import WorkCitation from './WorkCitation.vue'
import { CITATION_STYLE_EVENT, resetImportedStylesForTests } from './styles'

type StyleGlobal = { __prksCitationStyle?: string }

function setLibraryStyle(style: string): void {
  ;(globalThis as StyleGlobal).__prksCitationStyle = style
  window.dispatchEvent(new CustomEvent(CITATION_STYLE_EVENT))
}

beforeEach(() => {
  formatCitations.mockClear()
  ;(globalThis as StyleGlobal).__prksCitationStyle = 'apa'
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetImportedStylesForTests()
  delete (globalThis as StyleGlobal).__prksCitationStyle
  document.body.innerHTML = ''
})

describe('WorkCitation', () => {
  it('says when the style cites the work only in the text', async () => {
    formatCitations.mockResolvedValueOnce({ html: '', text: '', entries: [
      { html: '(Horvat)', text: '(Horvat)', runs: [{ text: '(Horvat)', italic: false }], inText: true } as never,
    ] })
    const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    expect(wrapper.get('[data-prks-role="work-citation-in-text"]').text()).toContain('only in the text')
    await wrapper.setProps({ revision: 'r2' })
    await flushPromises()
    expect(wrapper.find('[data-prks-role="work-citation-in-text"]').exists()).toBe(false)
  })

  it('cites again when PRKS has saved an edit that was still on its way', async () => {
    let tell: (event: unknown) => void = () => {}
    const stop = vi.fn()
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof tell) => { tell = listener; return stop } })
    const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    tell({ acknowledged: {}, operation: 'ADD_FOLDER_ITEM' })
    await flushPromises()
    expect(formatCitations).toHaveBeenCalledTimes(1)
    tell({ relayed: { acknowledged: {}, operation: 'SET_WORK_METADATA_FIELD' } })
    await flushPromises()
    expect(formatCitations).toHaveBeenCalledTimes(2)
    wrapper.unmount()
    expect(stop).toHaveBeenCalled()
  })

  it('drops the copied mark and an older read when PRKS has saved an edit', async () => {
    let tell: (event: unknown) => void = () => {}
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof tell) => { tell = listener; return vi.fn() } })
    document.body.innerHTML = '<details open><div id="citation"></div></details>'
    const details = document.querySelector('details')!
    const wrapper = mount(WorkCitation, { attachTo: '#citation', props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('button').text()).toBe('Copied')
    const saved = { acknowledged: {}, operation: 'SET_WORK_METADATA_FIELD' }
    tell(saved)
    await flushPromises()
    expect(wrapper.get('button').text()).toBe('Copy citation')

    let answer: (value: unknown) => void = () => {}
    formatCitations.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }) as never)
    tell(saved)
    await flushPromises()
    details.open = false
    tell(saved)
    answer({ html: 'Old', text: 'Old', entries: [{ html: 'Old', text: 'Old', runs: [{ text: 'Old', italic: false }] }] })
    await flushPromises()
    const before = formatCitations.mock.calls.length
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await flushPromises()
    expect(formatCitations.mock.calls.length).toBeGreaterThan(before)
    expect(wrapper.text()).not.toContain('Old')
    wrapper.unmount()
  })

  it('offers a direct retry instead of copying a stale citation after a failed refresh', async () => {
    const wrapper = mount(WorkCitation, { attachTo: document.body, props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    formatCitations.mockRejectedValueOnce(new Error('Unavailable'))
    await wrapper.setProps({ revision: 'r2' })
    await flushPromises()
    expect(wrapper.find('[data-prks-role="work-citation-copy"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Cited in apa')
    const retry = wrapper.get<HTMLButtonElement>('[data-prks-role="work-citation-retry"]')
    retry.element.focus()
    await retry.trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-prks-role="work-citation-text"]').text()).toBe('Cited in apa')
    const action = wrapper.get('[data-prks-role="work-citation-copy"]')
    expect(action.attributes('aria-disabled')).toBeUndefined()
    expect(document.activeElement).toBe(action.element)
    wrapper.unmount()
  })

  it('ignores late clipboard feedback after switching Works', async () => {
    let finish!: () => void
    vi.mocked(copyRichText).mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = () => resolve(true) }))
    const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    const copy = () => wrapper.get('[data-prks-role="work-citation-copy"]')
    const before = vi.mocked(copyRichText).mock.calls.length
    await copy().trigger('click')
    expect(copyRichText).toHaveBeenCalledTimes(before + 1)
    await wrapper.setProps({ workId: 'W-2' })
    await flushPromises()
    finish()
    await flushPromises()
    expect(copy().text()).toBe('Copy citation')
    wrapper.unmount()
  })

  it('follows a Library style change while a Work without its own style stays mounted', async () => {
    const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
    await flushPromises()
    expect(wrapper.get('[data-prks-role="work-citation-style"]').text()).toContain('APA')
    expect(wrapper.get('[data-prks-role="work-citation-text"]').text()).toBe('Cited in apa')

    setLibraryStyle('ieee')
    await flushPromises()
    expect(wrapper.get('[data-prks-role="work-citation-style"]').text()).toBe('IEEE')
    expect(wrapper.get('[data-prks-role="work-citation-text"]').text()).toBe('Cited in ieee')
    expect(formatCitations).toHaveBeenLastCalledWith(expect.any(Array), 'ieee')
    wrapper.unmount()
  })

  it('keeps a Work’s own style when the Library style changes', async () => {
    const wrapper = mount(WorkCitation, {
      props: { workId: 'W-1', workStyle: 'modern-language-association', revision: 'r1' },
    })
    await flushPromises()
    const calls = formatCitations.mock.calls.length
    setLibraryStyle('ieee')
    await flushPromises()
    expect(wrapper.get('[data-prks-role="work-citation-style"]').text()).toContain('MLA')
    expect(formatCitations.mock.calls.length).toBe(calls)
    wrapper.unmount()
  })

  it('cites in the Library style when another session deleted the Work’s imported style', async () => {
    const house = `custom-${'d'.repeat(32)}`
    let listed = [{ id: house, title: 'House', created_at: 'x' }]
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ styles: listed }))))
    formatCitations.mockImplementationOnce(async () => {
      listed = []
      throw new PrksApiError('Citation style not found.', 404)
    })
    const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: house, revision: 'r1' } })
    await flushPromises()
    expect(formatCitations.mock.calls[0]?.[1]).toBe(house)
    expect(formatCitations).toHaveBeenLastCalledWith(expect.any(Array), 'apa')
    expect(wrapper.get('[data-prks-role="work-citation-text"]').text()).toBe('Cited in apa')
    expect(wrapper.get('[data-prks-role="work-citation-style"]').text()).toContain('APA')
    wrapper.unmount()
  })

  it('labels the copy button and its feedback in the current language', async () => {
    const original = window.prksI18n
    const runtime = createI18nRuntime({
      catalogs: { en: bundledCatalogs().en!, de: { citations: { copy: 'Zitat kopieren' }, common: { status: { copied: 'Kopiert' } } } },
      locales: [
        { code: 'en', nativeName: 'English', dir: 'ltr' },
        { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
      ],
      storage: null,
      languages: () => ['de'],
    })
    window.prksI18n = runtime
    installLocaleReactivity(runtime)
    try {
      const wrapper = mount(WorkCitation, { props: { workId: 'W-1', workStyle: '', revision: 'r1' } })
      await flushPromises()
      const button = () => wrapper.get('[data-prks-role="work-citation-copy"]')
      expect(button().text()).toBe('Zitat kopieren')
      await button().trigger('click')
      await flushPromises()
      expect(button().text()).toBe('Kopiert')
      runtime.setPreference('en')
      await flushPromises()
      expect(button().text()).toBe('Copied')
      wrapper.unmount()
    } finally {
      window.prksI18n = original
    }
  })
})
