<script setup lang="ts">
import { computed } from 'vue'
import ModalDialog from '../../modal/ModalDialog.vue'
import { t } from '../../i18n'
import AnnotatedBibliography from './AnnotatedBibliography.vue'
import { ANNOTATED_BIBLIOGRAPHY_ID, bibliographyRequest } from './opening'

const count = computed(() => new Set(bibliographyRequest.value?.parts.flatMap(({ workIds }) => workIds)).size)
</script>

<template>
  <ModalDialog
    :id="ANNOTATED_BIBLIOGRAPHY_ID" fit-viewport dialog-class="modal-wide" body-class="modal-body--scroll"
    :title="t('citations.annotated.heading', { count })"
  >
    <AnnotatedBibliography />
  </ModalDialog>
</template>
