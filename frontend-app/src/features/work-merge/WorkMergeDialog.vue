<script setup lang="ts">
import ModalDialog from '../../modal/ModalDialog.vue'
import WorkMergeForm from './WorkMergeForm.vue'
</script>

<template>
  <ModalDialog id="work-merge-modal" title="Merge into another file" body-class="modal-body--scroll">
    <WorkMergeForm />
  </ModalDialog>
</template>
