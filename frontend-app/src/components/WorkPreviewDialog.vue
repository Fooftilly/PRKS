<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { t } from '../i18n'
import { isDialogOpen } from '../modal/dialogs'
import ModalDialog from '../modal/ModalDialog.vue'
import WorkPreviewBody from './WorkPreviewBody.vue'
import { WORK_PREVIEW_MODAL, workPreview } from './work-preview'

const title = computed(() => workPreview.value?.title ?? t('components.workCard.untitled'))

function close(): void {
  if (isDialogOpen(WORK_PREVIEW_MODAL)) window.requestModalClose?.('navigate')
}

function onKey(event: KeyboardEvent): void {
  if (window.prksShortcutLetter?.(event) !== 'p' || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
  event.preventDefault()
  close()
}

onMounted(() => window.addEventListener('hashchange', close))
onBeforeUnmount(() => window.removeEventListener('hashchange', close))
</script>

<template>
  <ModalDialog
    :id="WORK_PREVIEW_MODAL"
    fit-viewport
    with-footer
    :title="title"
    dialog-class="modal--work-preview"
    body-class="modal-body--scroll"
    @keydown="onKey"
  >
    <WorkPreviewBody @close="close" />
  </ModalDialog>
</template>
