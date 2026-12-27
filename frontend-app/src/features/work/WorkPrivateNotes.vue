<script setup lang="ts">
import { t } from '../../i18n'
import { onMounted, ref } from 'vue'
import { readOnly } from '../library-role/role'
import EditorRecoveryNotice from '../editor-recovery/EditorRecoveryNotice.vue'
import type { WorkPrivateNoteOwner } from './private-note-session'
import { openPrivateNotesRecoveryReview, privateNotesRecoveryView } from './private-notes-recovery'

const props = defineProps<{
  workId: string
  initialText: string
  owner: WorkPrivateNoteOwner
}>()

const field = ref<HTMLTextAreaElement | null>(null)
/* Browser-local drafts of these Reminders (#474), from the owner's recovery adapter. */
const recoveryView = privateNotesRecoveryView(props.owner)

onMounted(() => {
  if (field.value) field.value.value = props.initialText
  window.prksBindPrivateNotesField?.('work', props.workId, props.owner)
})
</script>

<template>
  <div class="doc-meta-card prks-private-notes-card">
    <div class="prks-private-notes-card__head">
      <h3 class="prks-private-notes-card__head-text">
        <label :for="`prks-private-notes-work-${workId}`">{{ t('work.surface.reminders') }}</label>
      </h3>
      <button
        type="button"
        class="prks-hint-btn prks-private-notes-card__hint-btn"
        data-prks-hint-type="notes-private-file"
        :aria-label="t('work.surface.aboutReminders')"
        aria-expanded="false"
        aria-controls="prks-hint-popover"
      >?</button>
      <p
        :id="`prks-private-notes-status-work-${workId}`"
        class="meta-row prks-private-notes-status"
        role="status"
        aria-atomic="true"
      ></p>
    </div>
    <EditorRecoveryNotice
      :view="recoveryView"
      subject="reminders"
      @review="(opener) => openPrivateNotesRecoveryReview(owner, opener)"
    />
    <textarea
      :id="`prks-private-notes-work-${workId}`"
      ref="field"
      class="prks-private-notes-input"
      rows="4"
      maxlength="8000"
      spellcheck="true"
      :readonly="readOnly"
      data-prks-notes-entity="work"
      :data-prks-notes-id="workId"
      :placeholder="t('work.surface.remindersPlaceholder')"
    ></textarea>
  </div>
</template>
