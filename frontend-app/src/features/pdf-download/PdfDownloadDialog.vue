<script setup lang="ts">
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import PdfDownloadForm from './PdfDownloadForm.vue'
import { PDF_DOWNLOAD_ID } from './opening'
</script>

<template>
  <ModalDialog :id="PDF_DOWNLOAD_ID" fit-viewport :title="t('pdfDownload.title')" body-class="modal-body--scroll">
    <PdfDownloadForm />
  </ModalDialog>
</template>
