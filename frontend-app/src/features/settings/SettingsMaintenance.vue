<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { textIndexSummary } from './backup-format'

const reindexBusy = ref(false)
const reindexStatus = shallowRef<LiveText>(NO_TEXT)
const linearizeBusy = ref(false)
const linearizeStatus = shallowRef<LiveText>(NO_TEXT)

async function rebuildIndex(): Promise<void> {
  if (reindexBusy.value) return
  if (typeof window.prksReindexPdfText !== 'function') {
    reindexStatus.value = () => t('settings.maintenance.textIndex.unavailable')
    return
  }
  reindexBusy.value = true
  reindexStatus.value = NO_TEXT
  try {
    const out = await window.prksReindexPdfText()
    reindexStatus.value = () => textIndexSummary(out)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    reindexStatus.value = () => message || t('settings.maintenance.textIndex.error')
  } finally {
    reindexBusy.value = false
  }
}

async function linearize(): Promise<void> {
  if (linearizeBusy.value) return
  if (typeof window.prksLinearizeExistingPdfs !== 'function') {
    linearizeStatus.value = () => t('settings.maintenance.linearize.unavailable')
    return
  }
  linearizeBusy.value = true
  linearizeStatus.value = NO_TEXT
  try {
    const out = await window.prksLinearizeExistingPdfs(true)
    const processed = Number(out.processed || 0)
    const changed = Number(out.changed || 0)
    const already = Number(out.already_linearized || 0)
    const skipped = Number(out.skipped || 0)
    const failed = Number(out.failed || 0)
    linearizeStatus.value = () => t('settings.maintenance.linearize.done', { processed, changed, already, skipped, failed })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    linearizeStatus.value = () => message || t('settings.maintenance.linearize.error')
  } finally {
    linearizeBusy.value = false
  }
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.maintenance.title') }}</h4>
  <p class="prks-settings-hint">{{ t('settings.maintenance.intro') }}</p>
  <section class="prks-settings-section" aria-labelledby="prks-settings-pdf-index-heading">
    <PrksSectionHeader id="prks-settings-pdf-index-heading">{{ t('settings.maintenance.textIndex.heading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.maintenance.textIndex.hint') }}</p>
    <PrksButton id="prks-reindex-pdf-text-btn" :busy="reindexBusy" :busy-label="t('settings.maintenance.textIndex.busy')" @click="rebuildIndex">
      {{ t('settings.maintenance.textIndex.action') }}
    </PrksButton>
    <p id="prks-reindex-pdf-text-status" class="prks-settings-hint" aria-live="polite">{{ reindexStatus() }}</p>
  </section>
  <section class="prks-settings-section prks-settings-section--sep" aria-labelledby="prks-settings-pdf-linearize-heading">
    <PrksSectionHeader id="prks-settings-pdf-linearize-heading">{{ t('settings.maintenance.linearize.heading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.maintenance.linearize.hint') }}</p>
    <PrksButton
      id="prks-linearize-existing-pdfs-btn"
      :busy="linearizeBusy"
      :busy-label="t('settings.maintenance.linearize.busy')"
      @click="linearize"
    >
      {{ t('settings.maintenance.linearize.action') }}
    </PrksButton>
    <p id="prks-linearize-existing-pdfs-status" class="prks-settings-hint" aria-live="polite">{{ linearizeStatus() }}</p>
  </section>
</template>
