<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import { LOOK_MODAL } from './look-request'
import LookForm from './LookForm.vue'
</script>

<template>
  <ModalDialog :id="LOOK_MODAL" edits fit-viewport with-footer :title="t('looks.title')" body-class="modal-body--scroll">
    <LookForm />
  </ModalDialog>
</template>
