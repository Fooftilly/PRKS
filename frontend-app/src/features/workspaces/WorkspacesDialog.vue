<script setup lang="ts">
import ModalDialog from '../../modal/ModalDialog.vue'
import WorkspacesForm from './WorkspacesForm.vue'
</script>

<template>
  <ModalDialog id="workspaces-modal" title="Workspaces">
    <WorkspacesForm />
  </ModalDialog>
</template>
