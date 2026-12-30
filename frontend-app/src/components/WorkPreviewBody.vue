<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { t } from '../i18n'
import { useDialogLifecycle } from '../modal/dialogs'
import PrksButton from './PrksButton.vue'
import { WORK_PREVIEW_MODAL, workPreview } from './work-preview'

const emit = defineEmits<{ close: [] }>()

const openButton = ref<InstanceType<typeof PrksButton> | null>(null)
const figure = ref<HTMLElement | null>(null)
const failed = ref(false)
/** A picture of a note is wider than the dialog, and whether it now shows at its own size. */
const cut = ref(false)
const full = ref(false)
const fitted = (event: Event) => {
  const picture = event.target as HTMLImageElement
  cut.value = picture.naturalWidth > picture.clientWidth
}

useDialogLifecycle({
  opened: () => {
    failed.value = false
    cut.value = false
    full.value = false
  },
  // On the picture itself the arrow keys scroll it.
  focusInitial: () => { void nextTick(() => (openButton.value ?? figure.value)?.focus()) },
  closed: () => { workPreview.value = null },
})

function openFile(): void {
  const preview = workPreview.value
  if (!preview?.href) return
  emit('close')
  if (preview.card) window.prksExpectPlaceOfLink?.(preview.card, preview.tabId)
  window.prksNavigate?.(preview.href, { tabId: preview.tabId })
}
</script>

<template>
  <figure v-if="workPreview" ref="figure" tabindex="-1" class="work-preview" :class="{ 'work-preview--video': workPreview.href && !workPreview.page, 'work-preview--picture': !workPreview.href, 'work-preview--full': full }">
    <p v-if="failed" role="status">{{ t('components.workPreview.failed') }}</p>
    <img v-else :key="workPreview.src" class="work-preview__img" :alt="workPreview.href ? '' : workPreview.title" :src="workPreview.src" @load="fitted" @error="failed = true" />
  </figure>
  <Teleport v-if="workPreview && !workPreview.href" defer :to="`#${WORK_PREVIEW_MODAL}-footer`">
    <PrksButton v-if="cut" :icon="full ? 'minimize-2' : 'maximize-2'" @click="full = !full">
      {{ full ? t('components.workPreview.fit') : t('components.workPreview.full') }}
    </PrksButton>
  </Teleport>
  <Teleport v-if="workPreview?.href" defer :to="`#${WORK_PREVIEW_MODAL}-footer`">
    <span v-if="workPreview?.page" class="work-preview__page">{{ t('components.workPreview.page', { page: workPreview.page }) }}</span>
    <PrksButton ref="openButton" variant="primary" icon="book-open" @click="openFile">{{ t('components.workPreview.open') }}</PrksButton>
  </Teleport>
</template>
