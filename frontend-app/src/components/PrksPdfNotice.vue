<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { t } from '../i18n'
import PrksInlineMessage from './PrksInlineMessage.vue'

/** Says that a PDF is locked or damaged before it is added. A file that cannot be checked gets no notice. */
const props = defineProps<{ source: Blob | string | null }>()

const condition = ref<'locked' | 'damaged' | null>(null)
let latest = 0

watch(() => props.source, async (source) => {
  const check = ++latest
  condition.value = null
  if (!source) return
  const found = await Promise.resolve(window.prksInspectPdf?.(source)).catch(() => null)
  if (check === latest) condition.value = found === 'locked' || found === 'damaged' ? found : null
}, { immediate: true })
onBeforeUnmount(() => { latest += 1 })
</script>

<template>
  <PrksInlineMessage v-if="condition" tone="warning" status :data-prks-pdf-notice="condition">
    {{ condition === 'locked' ? t('work.pdfFile.lockedNotice') : t('work.pdfFile.damagedNotice') }}
  </PrksInlineMessage>
</template>
