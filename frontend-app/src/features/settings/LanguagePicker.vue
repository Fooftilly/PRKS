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

const systemName = runtime.locales.find((item) => item.code === runtime.systemLocale)?.nativeName ?? runtime.systemLocale

/** A stored preference the picker does not list (the pseudo-locale) still shows as chosen. */
const options = computed(() => {
  const listed = runtime.locales.map((info) => ({ code: info.code, name: info.nativeName }))
  const current = preference.value
  if (current !== SYSTEM_PREFERENCE && !listed.some((item) => item.code === current)) listed.push({ code: current, name: current })
  return [
    { code: SYSTEM_PREFERENCE, name: t('settings.language.systemDefault', { language: systemName }) },
    ...listed,
  ]
})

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
    <div
      v-if="options.length <= 4"
      id="prks-settings-language"
      class="prks-settings-options prks-segmented prks-segmented--normal"
      role="group"
      :aria-label="t('settings.language.label')"
      aria-describedby="prks-settings-language-help"
    >
      <button
        v-for="option in options"
        :key="option.code"
        type="button"
        class="prks-segmented__btn"
        :value="option.code"
        :lang="option.code === SYSTEM_PREFERENCE ? undefined : option.code"
        :aria-pressed="preference === option.code"
        @click="runtime.setPreference(option.code)"
      >{{ option.name }}</button>
    </div>
    <select
      v-else
      id="prks-settings-language"
      class="prks-settings-text-input"
      :aria-label="t('settings.language.label')"
      :value="preference"
      aria-describedby="prks-settings-language-help"
      @change="onChange"
    >
      <option
        v-for="option in options"
        :key="option.code"
        :value="option.code"
        :lang="option.code === SYSTEM_PREFERENCE ? undefined : option.code"
      >{{ option.name }}</option>
    </select>
    <p id="prks-settings-language-help" class="prks-settings-hint">{{ t('settings.language.help') }}</p>
  </section>
</template>
