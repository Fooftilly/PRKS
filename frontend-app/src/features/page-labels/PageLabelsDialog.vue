<script setup lang="ts">
import ModalDialog from '../../modal/ModalDialog.vue'
import PageLabelsForm from './PageLabelsForm.vue'
</script>

<template>
  <ModalDialog id="page-labels-modal" title="Page numbering" dialog-class="modal-wide" body-class="modal-body--scroll">
    <PageLabelsForm />
  </ModalDialog>
</template>
