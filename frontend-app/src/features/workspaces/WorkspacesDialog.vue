<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import WorkspacesForm from './WorkspacesForm.vue'
</script>

<template>
  <ModalDialog fit-viewport id="workspaces-modal" :title="t('workspaces.title')" body-class="modal-body--scroll">
    <WorkspacesForm />
  </ModalDialog>
</template>
