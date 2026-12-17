<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { ref, shallowRef } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'

type Outcome = 'neutral' | 'error'
const reindexBusy = ref(false)
const reindexTone = ref<Outcome>('neutral')
const reindexStatus = shallowRef<LiveText>(NO_TEXT)

async function rebuildIndex(): Promise<void> {
  if (reindexBusy.value) return
  if (typeof window.prksReindexPdfText !== 'function') {
    reindexTone.value = 'error'
    reindexStatus.value = () => t('settings.maintenance.textIndex.unavailable')
    return
  }
  reindexBusy.value = true
  reindexStatus.value = NO_TEXT
  try {
    const out = await window.prksReindexPdfText()
    // The worker runs later. The zero counters in this response are not results.
    if (!out || typeof out !== 'object' || typeof out.queued !== 'boolean') {
      reindexTone.value = 'error'
      reindexStatus.value = () => t('settings.maintenance.textIndex.error')
      return
    }
    reindexTone.value = 'neutral'
    reindexStatus.value = () => t(out.queued ? 'settings.maintenance.textIndex.queued' : 'settings.maintenance.textIndex.pending')
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    reindexTone.value = 'error'
    reindexStatus.value = () => message || t('settings.maintenance.textIndex.error')
  } finally {
    reindexBusy.value = false
  }
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.maintenance.title') }}</h4>
  <p class="prks-settings-hint">{{ t('settings.maintenance.intro') }}</p>
  <section class="prks-settings-section" aria-labelledby="prks-settings-pdf-index-heading">
    <div class="prks-maintenance-tool">
      <div>
        <PrksSectionHeader id="prks-settings-pdf-index-heading">{{ t('settings.maintenance.textIndex.heading') }}</PrksSectionHeader>
        <p id="prks-reindex-pdf-text-hint" class="prks-settings-hint">{{ t('settings.maintenance.textIndex.hint') }}</p>
      </div>
      <PrksButton
        id="prks-reindex-pdf-text-btn"
        icon="search"
        aria-describedby="prks-reindex-pdf-text-hint"
        :busy="reindexBusy"
        :busy-label="t('settings.maintenance.textIndex.busy')"
        @click="rebuildIndex"
      >{{ t('settings.maintenance.textIndex.action') }}</PrksButton>
    </div>
    <div id="prks-reindex-pdf-text-status" role="status">
      <PrksInlineMessage v-if="reindexStatus()" :tone="reindexTone" class="prks-maintenance-result">
        <PrksIcon :name="reindexTone === 'neutral' ? 'clock' : 'triangle-alert'" size="nav" aria-hidden="true" />
        <span>{{ reindexStatus() }}</span>
      </PrksInlineMessage>
    </div>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-pdf-linearize-heading">
    <div class="prks-maintenance-tool">
      <div>
        <PrksSectionHeader id="prks-settings-pdf-linearize-heading">{{ t('settings.maintenance.linearize.heading') }}</PrksSectionHeader>
        <p id="prks-linearize-existing-pdfs-hint" class="prks-settings-hint">{{ t('settings.maintenance.linearize.hint') }}</p>
      </div>
      <!-- POST /linearize-existing-pdfs always returns 501 for immutable stored PDFs. -->
      <PrksButton
        id="prks-linearize-existing-pdfs-btn"
        icon="lock"
        aria-describedby="prks-linearize-existing-pdfs-hint"
        disabled
      >{{ t('settings.maintenance.linearize.unavailable') }}</PrksButton>
    </div>
  </section>
</template>
