<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { i18nRuntime, t } from '../../i18n'
import { SYSTEM_PREFERENCE } from '../../i18n/locales'

const runtime = i18nRuntime()
const preference = ref(runtime.preference)
const stop = runtime.subscribe(() => {
  preference.value = runtime.preference
})
onBeforeUnmount(stop)

/** A stored preference the picker does not list (the pseudo-locale) still shows as chosen. */
const options = computed(() => {
  const listed = runtime.locales.map((info) => ({ code: info.code, name: info.nativeName }))
  const current = preference.value
  if (current !== SYSTEM_PREFERENCE && !listed.some((item) => item.code === current)) listed.push({ code: current, name: current })
  return listed
})

const systemName = runtime.locales.find((item) => item.code === runtime.systemLocale)?.nativeName ?? runtime.systemLocale

function onChange(event: Event): void {
  const el = event.target
  if (!(el instanceof HTMLSelectElement)) return
  runtime.setPreference(el.value)
}
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-language-heading">
    <PrksSectionHeader id="prks-settings-language-heading">
      {{ t('settings.language.legend') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </PrksSectionHeader>
    <label for="prks-settings-language" class="prks-sr-only">{{ t('settings.language.label') }}</label>
    <select
      id="prks-settings-language"
      class="prks-settings-text-input"
      :value="preference"
      aria-describedby="prks-settings-language-help"
      @change="onChange"
    >
      <option :value="SYSTEM_PREFERENCE">{{ t('settings.language.systemDefault', { language: systemName }) }}</option>
      <option v-for="option in options" :key="option.code" :value="option.code" :lang="option.code">{{ option.name }}</option>
    </select>
    <p id="prks-settings-language-help" class="prks-settings-hint">{{ t('settings.language.help') }}</p>
  </section>
</template>
