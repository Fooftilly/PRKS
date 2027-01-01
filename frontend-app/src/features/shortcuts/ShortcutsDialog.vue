<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import ShortcutsList from './ShortcutsList.vue'
import { onShortcutKey, SHORTCUTS_DIALOG_ID, singleKeyShortcuts } from './shortcuts'

window.prksSingleKeyShortcuts = () => singleKeyShortcuts.value
onMounted(() => document.addEventListener('keydown', onShortcutKey))
onBeforeUnmount(() => document.removeEventListener('keydown', onShortcutKey))
</script>

<template>
  <ModalDialog fit-viewport :id="SHORTCUTS_DIALOG_ID" :title="t('shortcuts.title')" body-class="modal-body--scroll">
    <ShortcutsList />
  </ModalDialog>
</template>
