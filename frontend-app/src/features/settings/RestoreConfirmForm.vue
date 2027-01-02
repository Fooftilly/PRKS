<script setup lang="ts">
import { t } from '../../i18n'
import { computed, ref } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { getBackupOverview } from '../../api/backups'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { prksQueryKeys } from '../../query/keys'
import { focusField } from '../create-forms/keyboard'
import BackupDownload from './BackupDownload.vue'
import LeftOutFiles from './LeftOutFiles.vue'
import { forgetBackupOutcome } from './backup-download'
import { contentsText, fewerText, formatBackupCreated } from './backup-format'
import { RESTORE_CONFIRM_WORD, confirmReady, requestRestore, resetRestoreConfirm, restoreSession } from './restore-session'

/**
 * Body of the "Replace library?" dialog (#1036). It compares the library now
 * with the verified backup; only then can RESTORE be typed, which enables the
 * restore. The Backup panel runs it and reports here and in its own status.
 */
const ready = computed(() => confirmReady())
const overview = useQuery({
  queryKey: prksQueryKeys.backups.overview(),
  // Read at each opening: the library may have changed since the last one.
  enabled: false,
  retry: false,
  queryFn: ({ signal }) => getBackupOverview(signal),
})
const failed = ref(false)

async function compare(): Promise<void> {
  failed.value = false
  const read = await overview.refetch()
  if (read.isSuccess) restoreSession.compared = true
  else failed.value = true
}

const library = computed(() => (restoreSession.compared ? overview.data.value?.library : undefined))
const backup = computed(() => restoreSession.backup ?? {})

function contents(source: Record<string, unknown>, key: 'settings.restore.contentsChanged' | 'settings.restore.contentsMade', time: string): string {
  return time ? t(key, { contents: contentsText(source), time }) : t('settings.restore.contents', { contents: contentsText(source) })
}
const libraryText = computed(() => (library.value
  ? contents({ ...library.value }, 'settings.restore.contentsChanged', formatBackupCreated(library.value.changed_at)) : ''))
const made = computed(() => formatBackupCreated(backup.value.created_at))
const backupText = computed(() => contents(backup.value, 'settings.restore.contentsMade', made.value))
const fewer = computed(() => (library.value ? fewerText({ ...library.value }, backup.value) : ''))

function onSubmit(): void {
  void requestRestore()
}

useDialogLifecycle({
  opened: () => {
    resetRestoreConfirm()
    forgetBackupOutcome()
    void compare()
  },
  focusInitial: () => focusField('prks-restore-confirm-input'),
})
</script>

<template>
  <p class="prks-settings-hint">{{ t('settings.restore.replaces') }}</p>
  <template v-if="failed">
    <PrksInlineMessage tone="error" status>{{ t('settings.restore.compareFailed') }}</PrksInlineMessage>
    <PrksButton id="prks-restore-compare-retry" @click="compare">{{ t('settings.restore.retry') }}</PrksButton>
  </template>
  <p v-else-if="!library" class="prks-settings-hint" aria-live="polite">{{ t('settings.restore.comparing') }}</p>
  <template v-else>
    <dl id="prks-restore-compare" class="prks-restore-compare">
      <div><dt>{{ t('settings.restore.now') }}</dt><dd>{{ libraryText }}</dd></div>
      <div><dt>{{ t('settings.restore.backup') }}</dt><dd>{{ backupText }}</dd></div>
    </dl>
    <PrksInlineMessage v-if="made || fewer" id="prks-restore-loss" tone="warning">
      <!-- Always shown: a deletion after the backup leaves no date and no lower count. -->
      <span v-if="made">{{ t('settings.restore.older', { time: made }) }}</span>
      {{ ' ' }}
      <span v-if="fewer">{{ t('settings.restore.fewer', { list: fewer }) }}</span>
    </PrksInlineMessage>
  </template>
  <LeftOutFiles :backup="restoreSession.backup" />
  <BackupDownload id-prefix="prks-restore-backup" :label="t('settings.restore.downloadNow')" />
  <label for="prks-restore-confirm-input" class="prks-settings-section__title">{{ t('settings.restore.typeToConfirm', { word: RESTORE_CONFIRM_WORD }) }}</label>
  <input
    id="prks-restore-confirm-input"
    v-model="restoreSession.confirmText"
    type="text"
    class="prks-settings-text-input"
    autocomplete="off"
    spellcheck="false"
    :placeholder="RESTORE_CONFIRM_WORD"
    :readonly="!restoreSession.compared"
    :disabled="restoreSession.busy"
  >
  <p id="prks-restore-confirm-status" class="prks-settings-hint" aria-live="polite">{{ restoreSession.confirmStatus() }}</p>
  <PrksButton id="prks-restore-confirm-submit" :disabled="!ready" @click="onSubmit">{{ t('settings.restore.submit') }}</PrksButton>
</template>
