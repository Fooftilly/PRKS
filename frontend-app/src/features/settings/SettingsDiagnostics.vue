<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import EditorRecoveryDiagnostics from '../editor-recovery/EditorRecoveryDiagnostics.vue'
import PerformanceDiagnostics from '../performance-diagnostics/PerformanceDiagnostics.vue'

withDefaults(defineProps<{ owns?: boolean }>(), { owns: true })

const clearing = ref(false)
const clearStatus = shallowRef<LiveText>(NO_TEXT)

async function refreshCache(): Promise<void> {
  await window.prksLoadOfflineCacheStatus?.()
}

async function clearCache(): Promise<void> {
  const confirmed = window.prksConfirmDestructive
    ? await window.prksConfirmDestructive({
        title: t('settings.diagnostics.offline.confirmTitle'),
        message: t('settings.diagnostics.offline.confirmMessage'),
        confirmLabel: t('settings.diagnostics.offline.clear'),
      })
    : window.confirm(t('settings.diagnostics.offline.confirmFallback'))
  if (!confirmed) return
  clearing.value = true
  try {
    const cleared = await window.prksOfflineClearCache?.()
    clearStatus.value = () => t(cleared === true ? 'settings.diagnostics.offline.cleared' : 'settings.diagnostics.offline.clearFailed')
  } catch {
    clearStatus.value = () => t('settings.diagnostics.offline.clearFailed')
  } finally {
    clearing.value = false
  }
  await refreshCache().catch(() => {})
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.diagnostics.title') }}</h4>
  <section v-if="owns" class="prks-settings-section" aria-labelledby="prks-settings-perf-heading">
    <PrksSectionHeader id="prks-settings-perf-heading">{{ t('settings.diagnostics.perf.heading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.diagnostics.perf.hint') }}</p>
    <div id="prks-settings-perf-root">
      <PerformanceDiagnostics />
    </div>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-offline-heading">
    <div class="prks-sync-heading">
      <PrksSectionHeader id="prks-settings-offline-heading" tabindex="-1">
        {{ t('settings.diagnostics.offline.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
      </PrksSectionHeader>
      <PrksButton id="prks-offline-cache-refresh-btn" icon="refresh-cw"
        :compact-label="t('settings.diagnostics.offline.refresh')" @click="refreshCache" />
    </div>
    <!-- v-once: the classic offline reader writes this node and inserts the sync list beside it. -->
    <div v-once>
      <p id="prks-offline-cache-summary" class="prks-settings-hint" aria-live="polite">{{ t('settings.diagnostics.offline.loading') }}</p>
    </div>
    <p class="prks-settings-hint">{{ t('settings.diagnostics.offline.hint') }}</p>
    <div class="prks-backup-restore-row">
      <PrksButton id="prks-offline-cache-clear-btn" :busy="clearing" :busy-label="t('settings.diagnostics.offline.clearing')" @click="clearCache">
        {{ t('settings.diagnostics.offline.clear') }}
      </PrksButton>
    </div>
    <p id="prks-offline-cache-status" class="prks-settings-hint" aria-live="polite">{{ clearStatus() }}</p>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-recovery-heading">
    <PrksSectionHeader id="prks-settings-recovery-heading">
      {{ t('settings.diagnostics.recovery.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.diagnostics.recovery.hint') }}</p>
    <div id="prks-settings-recovery-root">
      <EditorRecoveryDiagnostics />
    </div>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-about-heading">
    <PrksSectionHeader id="prks-settings-about-heading">{{ t('settings.diagnostics.about.heading') }}</PrksSectionHeader>
    <p id="prks-copyright-notice" class="prks-settings-hint">{{ t('settings.diagnostics.about.copyright') }}</p>
    <p class="prks-settings-hint">{{ t('settings.diagnostics.about.license') }}</p>
    <p class="prks-settings-hint">
      <a id="prks-source-code-link" href="https://github.com/Fooftilly/PRKS" target="_blank" rel="noopener noreferrer">{{ t('settings.diagnostics.about.source') }}</a>
      ·
      <a id="prks-license-link" href="https://github.com/Fooftilly/PRKS/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">{{ t('settings.diagnostics.about.licenseText') }}</a>
      ·
      <a id="prks-third-party-link" href="https://github.com/Fooftilly/PRKS/blob/master/THIRD_PARTY_NOTICES.md" target="_blank" rel="noopener noreferrer">{{ t('settings.diagnostics.about.thirdParty') }}</a>
    </p>
  </section>
</template>
