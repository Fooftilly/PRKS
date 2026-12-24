<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { deploymentSettingsErrorMessage, getDeploymentSettings } from '../../api/deployment-settings'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { retryWithFocus } from './retryFocus'

/**
 * Deployment settings (#612): how this PRKS was started, read-only.
 * The values come from the host (environment, Compose `.env`, secret files)
 * and are read once at start, so this panel never offers a Save button.
 */
const query = useQuery({
  queryKey: prksQueryKeys.deploymentSettings.list(),
  // Read only when the owner opens this category, never at Settings start.
  enabled: computed(() => settingsActiveCategory.value === 'deployment'),
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => getDeploymentSettings(signal),
})

// The panel stays mounted while other categories show and while Settings is
// closed, and the host may have restarted PRKS with new values since: read
// again each time the category or the Settings modal reopens on it. Only
// after a first read finished, with values or an error: the first read comes
// from `enabled`, and a failed one must not stick on reopen.
function readBefore(): boolean {
  return query.data.value !== undefined || query.isError.value
}
watch(settingsActiveCategory, (now, before) => {
  if (now === 'deployment' && before !== 'deployment' && readBefore()) void query.refetch()
})
watch(settingsOpenCount, () => {
  setOnly.value = false
  if (settingsActiveCategory.value === 'deployment' && readBefore()) void query.refetch()
})

const settings = computed(() => query.data.value?.settings ?? [])
const setOnly = ref(false)
const configured = computed(() => settings.value.filter((setting) => setting.source !== 'default'))
const changed = computed(() => configured.value.length)
const visibleSettings = computed(() => setOnly.value ? configured.value : settings.value)
watch(changed, (count) => {
  if (!count) setOnly.value = false
})

function sourceLabel(source: string): string {
  if (source === 'default') return t('settings.deployment.source.default')
  if (source === 'environment') return t('settings.deployment.source.environment')
  return t('settings.deployment.source.other', { source })
}
const errorText = computed(() => (query.error.value ? deploymentSettingsErrorMessage(query.error.value) : ''))
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.deployment.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-deployment-heading">
    <PrksSectionHeader id="prks-settings-deployment-heading">
      {{ t('settings.deployment.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.installation') }}</span>
    </PrksSectionHeader>
    <PrksInlineMessage v-if="errorText" tone="error" status>{{ errorText }}</PrksInlineMessage>
    <p v-else-if="query.isPending.value" class="prks-settings-hint" aria-live="polite">{{ t('settings.deployment.loading') }}</p>
    <template v-else>
      <p id="prks-deployment-summary" class="prks-settings-hint">
        {{ changed === 0 ? t('settings.deployment.allDefault') : t('settings.deployment.someSet', { count: changed, total: settings.length }) }}
      </p>
      <div class="prks-installation-actions">
        <div class="prks-segmented prks-segmented--normal" role="group" :aria-label="t('settings.deployment.filter')">
          <button id="prks-deployment-all" type="button" class="prks-segmented__btn"
            :aria-pressed="!setOnly" aria-controls="prks-deployment-settings" @click="setOnly = false">
            {{ t('settings.deployment.allCount', { total: settings.length }) }}
          </button>
          <button id="prks-deployment-set" type="button" class="prks-segmented__btn"
            :disabled="changed === 0" :aria-pressed="setOnly" aria-controls="prks-deployment-settings" @click="setOnly = true">
            {{ t('settings.deployment.setCount', { total: changed }) }}
          </button>
        </div>
        <PrksButton id="prks-deployment-refresh" icon="refresh-cw" :compact-label="t('common.action.refresh')"
          :busy="query.isFetching.value" @click="retryWithFocus($event, query.refetch)" />
      </div>
      <ul id="prks-deployment-settings" class="prks-deployment-list">
        <li v-for="setting in visibleSettings" :key="setting.key" class="prks-deployment-list__item" :data-configured="setting.source !== 'default'" :data-prks-setting="setting.key">
          <div class="prks-deployment-list__row">
            <code class="prks-deployment-list__key">{{ setting.key }}</code>
            <span class="prks-deployment-list__value">{{ setting.value }}</span>
            <span class="prks-settings-scope">{{ sourceLabel(setting.source) }}</span>
          </div>
          <p class="prks-deployment-list__summary">{{ setting.summary }}</p>
        </li>
      </ul>
      <I18nText tag="p" class="prks-settings-hint" keypath="settings.deployment.hint">
        <template #envFile><code translate="no">.env</code></template>
      </I18nText>
      <I18nText tag="p" class="prks-settings-hint" keypath="settings.deployment.checkHint">
        <template #command><code translate="no">python prks_app.py config check</code></template>
      </I18nText>
    </template>
    <div v-if="errorText" class="prks-form-actions">
      <PrksButton icon="rotate-ccw" :busy="query.isFetching.value" @click="retryWithFocus($event, query.refetch)">{{ t('settings.deployment.tryAgain') }}</PrksButton>
    </div>
  </section>
  <section
    v-if="query.data.value && !errorText"
    class="prks-settings-section"
    aria-labelledby="prks-settings-api-docs-heading"
  >
    <PrksSectionHeader id="prks-settings-api-docs-heading">{{ t('settings.deployment.apiHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.deployment.apiHint') }}</p>
    <p class="prks-settings-hint">
      <a id="prks-api-docs-link" href="/api/docs" target="_blank" rel="noopener noreferrer">{{ t('settings.deployment.apiLink') }}</a>
    </p>
  </section>
</template>
