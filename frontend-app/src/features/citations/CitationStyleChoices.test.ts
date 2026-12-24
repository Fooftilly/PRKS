import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import CitationStyleChoices from './CitationStyleChoices.vue'
import { CITATION_STYLES, importedStyles, resetImportedStylesForTests } from './styles'

enableAutoUnmount(afterEach)
afterEach(resetImportedStylesForTests)

const props = { id: 'meta-citation-style', work: true, label: 'Citation style', value: '' }

describe('Citation style choices', () => {
  it('names each shipped style by its visible text, describes it by its full name, and keeps inheritance distinct from an explicit choice', async () => {
    const view = mount(CitationStyleChoices, { props, attachTo: document.body })
    expect(view.get('input:checked').attributes('value')).toBe('')
    expect(view.findAll('.citation-grid input')).toHaveLength(CITATION_STYLES.length)
    for (const style of CITATION_STYLES) {
      const input = view.get(`input[value="${style.id}"]`)
      expect(input.attributes('aria-label')).toBeUndefined()
      const shown = input.element.closest('label')!.textContent!.trim()
      expect(shown).toBe(input.element.nextElementSibling?.textContent)
      const described = input.attributes('aria-describedby')
      if (shown === style.label) expect(described).toBeUndefined()
      else expect(document.getElementById(described!)?.textContent).toBe(style.label)
    }
    await view.get('input[value="apa"]').setValue()
    await view.setProps({ value: 'apa' })
    expect(view.get('.citation-current').text()).toContain('7th edition')
    await view.get('input[value=""]').setValue()
    expect(view.emitted('choose')).toEqual([['apa'], ['']])
  })

  it('keeps an unavailable choice intact through loading, disabling and removal', async () => {
    const id = 'custom-' + 'b'.repeat(32)
    const view = mount(CitationStyleChoices, { props: { ...props, value: id, disabled: true } })
    expect(view.text()).toContain('not available')
    expect(view.find('input:checked').exists()).toBe(false)
    importedStyles.value = [{ id, label: 'House notes' }]
    await view.vm.$nextTick()
    expect(view.get('input:checked').attributes('value')).toBe(id)
    expect(view.findAll('input:enabled')).toHaveLength(0)
    importedStyles.value = []
    await view.vm.$nextTick()
    expect(view.text()).toContain('not available')
    expect(view.emitted('choose')).toBeUndefined()
  })
})
