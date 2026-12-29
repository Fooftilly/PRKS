<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../i18n'
import { useDialogLifecycle } from '../modal/dialogs'
import PrksButton from './PrksButton.vue'
import { WORK_PREVIEW_MODAL, workPreview } from './work-preview'

const emit = defineEmits<{ close: [] }>()

const openButton = ref<InstanceType<typeof PrksButton> | null>(null)
const failed = ref(false)

useDialogLifecycle({
  opened: () => { failed.value = false },
  focusInitial: () => openButton.value?.focus(),
  closed: () => { workPreview.value = null },
})

function openFile(): void {
  const preview = workPreview.value
  if (!preview) return
  emit('close')
  window.prksExpectPlaceOfLink?.(preview.card, preview.tabId)
  window.prksNavigate?.(preview.href, { tabId: preview.tabId })
}
</script>

<template>
  <figure v-if="workPreview" class="work-preview" :class="{ 'work-preview--video': !workPreview.page }">
    <p v-if="failed" role="status">{{ t('components.workPreview.failed') }}</p>
    <img v-else :key="workPreview.src" class="work-preview__img" alt="" :src="workPreview.src" @error="failed = true" />
  </figure>
  <Teleport defer :to="`#${WORK_PREVIEW_MODAL}-footer`">
    <span v-if="workPreview?.page" class="work-preview__page">{{ t('components.workPreview.page', { page: workPreview.page }) }}</span>
    <PrksButton ref="openButton" variant="primary" icon="book-open" @click="openFile">{{ t('components.workPreview.open') }}</PrksButton>
  </Teleport>
</template>
