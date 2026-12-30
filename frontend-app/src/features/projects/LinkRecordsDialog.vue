<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import { LINK_RECORDS_MODAL, linkRequest } from './link-records'
import LinkRecordsForm from './LinkRecordsForm.vue'

const title = computed(() => linkRequest.value?.title ?? t('projects.link.pickRelated'))
</script>

<template>
  <ModalDialog :id="LINK_RECORDS_MODAL" edits fit-viewport with-footer :title="title" body-class="link-records-body">
    <LinkRecordsForm />
  </ModalDialog>
</template>
