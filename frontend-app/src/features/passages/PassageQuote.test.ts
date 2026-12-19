import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import PassageQuote from './PassageQuote.vue'

describe('PassageQuote', () => {
  afterEach(() => {
    delete window.prksCopyTextToClipboard
    window.prksI18n!.setPreference('en')
  })

  it('marks a search hit across a line break in the expanded quote and copies the original text', async () => {
    const quote = 'Opening line\n' + 'word '.repeat(90) + 'last\n  words.'
    let written = ''
    window.prksCopyTextToClipboard = async (text: string) => { written = text }
    const view = mount(PassageQuote, { props: { quote, name: 'Coda', pattern: /last words/iu } })
    const details = view.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    const full = view.get('[data-prks-role="whole-quote"]')
    expect(full.get('mark').text()).toBe('last\n  words')
    expect(full.element.textContent).toBe(quote)
    await view.get('[data-prks-role="copy-quote"]').trigger('click')
    await flushPromises()
    expect(written).toBe(quote)
  })

  it('names the state of a disclosure that a new search shows again', async () => {
    const quote = 'word '.repeat(36) + 'closing words'
    const view = mount(PassageQuote, { props: { quote, name: 'Coda', pattern: /closing words/iu } })
    const details = view.get('details')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    await view.setProps({ pattern: null })
    expect(view.find('details').exists()).toBe(false)
    await view.setProps({ pattern: /closing words/iu })
    const again = view.get('details').element as HTMLDetailsElement
    expect(again.open).toBe(true)
    expect(view.get('summary').text()).toBe('Show less')
  })

  it('says the copy outcome in the language shown now', async () => {
    window.prksCopyTextToClipboard = async () => undefined
    const view = mount(PassageQuote, { props: { quote: 'the devil speaks', name: 'Coda' } })
    const region = () => view.get('[aria-live="polite"]').text()
    await view.get('[data-prks-role="copy-quote"]').trigger('click')
    await flushPromises()
    expect(region()).toBe('Copied')
    window.prksI18n!.setPreference('en-XA')
    await flushPromises()
    expect(region()).toContain('⟦')
    expect(region()).not.toBe('Copied')
  })
})
