<script setup lang="ts">
import ModalDialog from '../../modal/ModalDialog.vue'
import WorkMergeForm from './WorkMergeForm.vue'
import { t } from '../../i18n'
</script>

<template>
  <ModalDialog edits fit-viewport id="work-merge-modal" :title="t('workMerge.title')" body-class="modal-body--scroll">
    <WorkMergeForm />
  </ModalDialog>
</template>
