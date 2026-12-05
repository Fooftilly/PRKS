<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import PersonMergeForm from './PersonMergeForm.vue'
</script>

<template>
  <ModalDialog id="person-merge-modal" :title="t('personMerge.title')" body-class="modal-body--scroll">
    <PersonMergeForm />
  </ModalDialog>
</template>
