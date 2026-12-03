<script setup lang="ts">
import ModalDialog from '../../modal/ModalDialog.vue'
import PersonMergeForm from './PersonMergeForm.vue'
</script>

<template>
  <ModalDialog id="person-merge-modal" title="Merge into another person" body-class="modal-body--scroll">
    <PersonMergeForm />
  </ModalDialog>
</template>
