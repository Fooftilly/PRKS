import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import LanguagePicker from '../features/settings/LanguagePicker.vue'
import { bundledCatalogs } from './catalog'
import { formatters, t } from './index'
import { createI18nRuntime, LOCALE_STORAGE_KEY } from './runtime'
import { installLocaleReactivity } from './vue'

const original = window.prksI18n

function installRuntime(storage: Storage, moreLanguages = false) {
  const en = bundledCatalogs().en!
  const runtime = createI18nRuntime({
    catalogs: { en, de: { settings: { language: { legend: 'Sprache' } } } },
    locales: [
      { code: 'en', nativeName: 'English', dir: 'ltr' },
      { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
      ...(moreLanguages ? [
        { code: 'fr', nativeName: 'Français', dir: 'ltr' as const },
        { code: 'it', nativeName: 'Italiano', dir: 'ltr' as const },
      ] : []),
    ],
    storage,
    languages: () => ['en-US'],
    document,
  })
  window.prksI18n = runtime
  installLocaleReactivity(runtime)
  return runtime
}

afterEach(() => {
  window.prksI18n = original
  localStorage.clear()
})

describe('Vue locale reactivity', () => {
  it('repaints messages and formatted values when the language changes', async () => {
    const runtime = installRuntime(localStorage)
    const Probe = defineComponent({
      render: () => h('p', `${t('settings.language.legend')} ${formatters().number(1234.5)}`),
    })
    const wrapper = mount(Probe)
    expect(wrapper.text()).toBe('Language 1,234.5')
    runtime.setPreference('de')
    await nextTick()
    expect(wrapper.text()).toBe('Sprache 1.234,5')
  })

  it('stores the picked language on this device and falls back per message', async () => {
    installRuntime(localStorage)
    const wrapper = mount(LanguagePicker)
    expect(wrapper.findAll('button').map((o) => o.text())).toEqual(['System default (English)', 'English', 'Deutsch'])
    const german = wrapper.get('button[lang="de"]')
    await german.trigger('click')
    expect(german.attributes('aria-pressed')).toBe('true')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('de')
    expect(wrapper.get('h3, h4, [id="prks-settings-language-heading"]').text()).toContain('Sprache')
    expect(wrapper.get('#prks-settings-language-help').text()).toContain('never translated')
    expect(document.documentElement.lang).toBe('de')
    await wrapper.get('button[value="system"]').trigger('click')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
    expect(wrapper.get('[aria-pressed="true"]').attributes('value')).toBe('system')
  })

  it('keeps a native picker for more than four choices', async () => {
    installRuntime(localStorage, true)
    const wrapper = mount(LanguagePicker)
    const select = wrapper.get('select')
    expect(select.findAll('option').map((o) => o.text())).toEqual([
      'System default (English)', 'English', 'Deutsch', 'Français', 'Italiano',
    ])
    await select.setValue('de')
    expect(document.documentElement.lang).toBe('de')
    await select.setValue('system')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
  })
})
