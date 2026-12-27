<script setup lang="ts">
/**
 * New recovery codes, shown once, with Copy, Download and Print. The printed
 * sheet leaves the page with them.
 */
import { onBeforeUnmount, ref } from 'vue'
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'

const props = defineProps<{
  codes: readonly string[]
  /** Whose codes they are; a saved copy names the account. */
  login: string
  listId: string
  /** Names the buttons and the status line: `<prefix>-copy`, `-download`, `-print`, `-status`. */
  idPrefix: string
}>()

const status = ref('')

async function copy(): Promise<void> {
  status.value = ''
  try {
    if (!window.prksCopyRecoveryCodes) throw new Error('sign-in.js is not loaded')
    await window.prksCopyRecoveryCodes(props.codes)
    status.value = t('account.recoveryCodes.copied')
  } catch {
    status.value = t('account.recoveryCodes.copyFailed')
  }
}

function download(): void {
  status.value = ''
  window.prksDownloadRecoveryCodes?.(props.codes, props.login)
}

function print(): void {
  status.value = ''
  window.prksPrintRecoveryCodes?.(props.codes, props.login)
}

onBeforeUnmount(() => window.prksForgetPrintedRecoveryCodes?.())
</script>

<template>
  <ul :id="listId" class="prks-recovery-codes" translate="no">
    <li v-for="code in codes" :key="code">{{ code }}</li>
  </ul>
  <div class="prks-form-actions">
    <PrksButton :id="`${idPrefix}-copy`" variant="secondary" @click="copy">{{ t('account.recoveryCodes.copy') }}</PrksButton>
    <PrksButton :id="`${idPrefix}-download`" variant="secondary" @click="download">{{ t('account.recoveryCodes.download') }}</PrksButton>
    <PrksButton :id="`${idPrefix}-print`" variant="secondary" @click="print">{{ t('account.recoveryCodes.print') }}</PrksButton>
  </div>
  <p :id="`${idPrefix}-status`" class="prks-field__help" role="status">{{ status }}</p>
</template>
