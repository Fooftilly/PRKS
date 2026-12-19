import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import PassageQuote from './PassageQuote.vue'

describe('PassageQuote', () => {
  afterEach(() => {
    delete window.prksCopyTextToClipboard
    window.prksI18n!.setPreference('en')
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
