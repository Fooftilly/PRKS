<script setup lang="ts">
import { computed } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { formatters, t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { formatByteSize } from '../create-forms/new-file/byte-size'
import { secondsLeft, type LargeUpload } from './large-uploads'

/** A large file on its way: how far it is, how long it takes, and what it leaves of the disk. */
const props = defineProps<{
  upload: LargeUpload
  /** The place names the file already. */
  unnamed?: boolean
}>()

const percent = computed(() => Math.floor((props.upload.sent / props.upload.file.size) * 100))

const unit = (value: number, name: 'minute' | 'hour') => formatters().number(value, { style: 'unit', unit: name, unitDisplay: 'long' })
const left = computed(() => {
  const seconds = secondsLeft(props.upload)
  if (seconds === null) return ''
  if (seconds < 60) return t('addSource.large.soon')
  const minutes = Math.round(seconds / 60)
  return t('addSource.large.left', { time: minutes < 90 ? unit(minutes, 'minute') : unit(Math.round(minutes / 60), 'hour') })
})
const facts = computed(() => joinFacts([
  t('addSource.large.sent', { sent: formatByteSize(props.upload.sent), size: formatByteSize(props.upload.file.size) }),
  props.upload.finishing ? t('addSource.large.finishing') : left.value,
  props.upload.after && !props.upload.after.low ? t('addSource.large.freeAfter', { free: formatByteSize(props.upload.after.free) }) : '',
]))
</script>

<template>
  <div class="large-upload" data-large-upload>
    <strong v-if="!unnamed" class="large-upload__name">{{ upload.file.name }}</strong>
    <div class="large-upload__line">
      <progress max="100" :value="percent" :aria-label="t('processing.queue.uploadingFile', { file: upload.file.name })">{{ percent }}%</progress>
      <PrksButton v-if="!upload.finishing" size="sm" :aria-label="t('addSource.large.stopFile', { file: upload.file.name })" @click="upload.stop()">{{ t('addSource.large.stop') }}</PrksButton>
    </div>
    <p class="large-upload__facts">{{ facts }}</p>
    <PrksInlineMessage v-if="upload.waiting" status data-large-upload-waiting>{{ t('addSource.large.waiting') }}</PrksInlineMessage>
    <PrksInlineMessage v-if="upload.after?.low" tone="warning" status data-large-upload-low>{{ t('addSource.large.low', { free: formatByteSize(upload.after.free) }) }}</PrksInlineMessage>
  </div>
</template>

<style scoped>
.large-upload {
  display: grid;
  gap: var(--space-xs);
  min-width: 0;
  padding-block: var(--space-xs);
}
.large-upload__name { overflow-wrap: anywhere; }
.large-upload__line {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.large-upload__line progress {
  flex: 1;
  min-width: 0;
  accent-color: var(--accent);
}
.large-upload :deep(.prks-inline-message) {
  margin: 0;
  padding: 0;
  font-size: var(--text-sm);
}
.large-upload__facts {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
</style>
