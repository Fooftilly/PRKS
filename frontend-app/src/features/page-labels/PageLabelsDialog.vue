<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import PageLabelsForm from './PageLabelsForm.vue'
</script>

<template>
  <ModalDialog edits fit-viewport id="page-labels-modal" :title="t('pageLabels.title')" dialog-class="modal-wide" body-class="modal-body--scroll">
    <PageLabelsForm />
  </ModalDialog>
</template>
