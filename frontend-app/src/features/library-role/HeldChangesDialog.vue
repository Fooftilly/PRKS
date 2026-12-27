<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import { useCopyFeedback } from '../copy-feedback'
import { HELD_CHANGES_DIALOG_ID, heldChanges, readHeldChanges, readOnly, type HeldChange } from './role'

const { copyText, result } = useCopyFeedback()
const busy = ref(false)
const error = ref('')

const rows = computed(() =>
  heldChanges.value.map((change) => ({
    change,
    id: change.op_id,
    what: window.prksRefusedChange?.(change).what ?? change.op_id,
    text: window.prksChangeText?.(change) ?? '',
  })),
)
const count = computed(() => rows.value.length)
const title = computed(() =>
  readOnly.value ? t('libraryRole.held.readerTitle') : t('libraryRole.held.askTitle', { count: count.value }),
)

function copyLabel(id: string): string {
  if (result.value?.id !== id) return t('sync.copyText')
  return result.value.ok ? t('common.status.copied') : t('common.status.copyFailed')
}

function close(): void {
  window.closeModals?.()
}

async function settle(action: () => Promise<unknown>, failed: () => string): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    await action()
    await readHeldChanges()
    if (!count.value) close()
  } catch {
    error.value = failed()
  } finally {
    busy.value = false
  }
}

function send(): Promise<void> {
  return settle(async () => {
    await window.prksSync?.store?.resumeHeld?.()
    window.prksSync?.changed?.()
  }, () => t('libraryRole.held.sendFailed'))
}

async function discard(change: HeldChange): Promise<void> {
  const confirmed = await window.prksConfirmDestructive?.({
    title: t('sync.discardTitle'),
    message: t('libraryRole.held.discardMessage'),
    confirmLabel: t('sync.discardConfirm'),
  })
  if (!confirmed) return
  await settle(
    () => Promise.resolve(window.prksSync?.store?.discardRestored?.(change.op_id)),
    () => t('sync.discardRetry'),
  )
}
</script>

<template>
  <ModalDialog :id="HELD_CHANGES_DIALOG_ID" fit-viewport with-footer :title="title" body-class="modal-body--scroll">
    <p>{{ readOnly ? t('libraryRole.held.readerLede') : t('libraryRole.held.askLede') }}</p>
    <ul class="prks-held-changes" data-prks-role="held-changes">
      <li v-for="row in rows" :key="row.id" class="prks-held-changes__row" data-prks-role="held-change">
        <span class="prks-held-changes__what">{{ row.what }}</span>
        <PrksButton size="sm" @click="copyText(row.id, row.text)">
          {{ copyLabel(row.id) }}
        </PrksButton>
        <PrksButton size="sm" variant="quiet-danger" :disabled="busy" @click="discard(row.change)">
          {{ t('sync.restored.discard') }}
        </PrksButton>
      </li>
    </ul>
    <PrksInlineMessage v-if="error" tone="error">{{ error }}</PrksInlineMessage>
    <Teleport defer :to="`#${HELD_CHANGES_DIALOG_ID}-footer`">
      <PrksButton @click="close">{{ readOnly ? t('common.action.close') : t('libraryRole.held.later') }}</PrksButton>
      <PrksButton v-if="!readOnly && count" variant="primary" :disabled="busy" data-prks-role="held-changes-send" @click="send">
        {{ t('libraryRole.held.send', { count }) }}
      </PrksButton>
    </Teleport>
  </ModalDialog>
</template>
