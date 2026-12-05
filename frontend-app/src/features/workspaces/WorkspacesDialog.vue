<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import WorkspacesForm from './WorkspacesForm.vue'
</script>

<template>
  <ModalDialog id="workspaces-modal" :title="t('workspaces.title')">
    <WorkspacesForm />
  </ModalDialog>
</template>
