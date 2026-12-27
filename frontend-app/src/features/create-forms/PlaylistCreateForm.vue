<script setup lang="ts">
import { t } from '../../i18n'
import { ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { fieldValue, setFieldValue } from './dom'
import { createPlaylistSaveGate } from './playlist-save'
import { serverRuleRefusal } from './server-rules'
import {
  clearPendingPlaylistAttachIfSame,
  readPendingPlaylistAttach,
  type PlaylistPending,
} from './submit'
import { createSubmitKeyHandler, focusField, focusInitialField } from './keyboard'

const playlistError = ref('')
const descriptionError = ref<string | null>(null)
// A failed create is not a Title problem, so it is shown for the form.
const saveError = ref('')
const playlistBusy = ref(false)
const gate = createPlaylistSaveGate()

interface PlaylistWindow {
  createPlaylist?: (title: string, description: string) => Promise<string | null>
  closeModals?: () => void
  prksCapturedWorkPanelStill?: (pending: PlaylistPending | null | undefined) => boolean
  addWorkToPlaylist?: (playlistId: string, workId: string, still: () => boolean) => Promise<unknown>
  prksTakePlaylistIndexCreateTabId?: () => string
  __prksReturnToWorkModalAfterPlaylist?: boolean
  prksNavigate?: (hash: string, options?: { tabId?: string }) => void
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
}

function runtime(): PlaylistWindow {
  return window as unknown as PlaylistWindow
}

function resetFields(): void {
  setFieldValue('playlist-title', '')
  setFieldValue('playlist-description', '')
  playlistError.value = ''
  descriptionError.value = null
  saveError.value = ''
  // New opening: allow a fresh Create. An older in-flight save keeps its own
  // opening token and captured pending attachment.
  playlistBusy.value = false
}

function checkTitle(): void {
  const title = fieldValue('playlist-title').trim()
  if (!title && playlistError.value === t('createForms.playlist.titleRequired')) return
  playlistError.value = serverRuleRefusal('CREATE_PLAYLIST', { title }) ?? ''
}

function checkDescription(): void {
  descriptionError.value = serverRuleRefusal('CREATE_PLAYLIST', { description: fieldValue('playlist-description').trim() })
}

async function onSave(): Promise<void> {
  const title = fieldValue('playlist-title').trim()
  const description = fieldValue('playlist-description').trim()
  // A new attempt replaces the last failure, whatever this one finds.
  saveError.value = ''
  if (!title) {
    playlistError.value = t('createForms.playlist.titleRequired')
    return
  }
  checkTitle()
  checkDescription()
  if (playlistError.value) {
    focusField('playlist-title')
    return
  }
  if (descriptionError.value) {
    focusField('playlist-description')
    return
  }
  const w = runtime()
  await gate.save({
    modal: () => {
      const el = document.getElementById('playlist-modal')
      return el instanceof HTMLElement ? el : null
    },
    isBusy: () => playlistBusy.value,
    setBusy: (busy) => {
      playlistBusy.value = busy
    },
    readDraft: () => ({ title, description }),
    createPlaylist: (nextTitle, nextDescription) => {
      if (typeof w.createPlaylist !== 'function') return Promise.reject(new Error(t('createForms.playlist.createFailed')))
      return w.createPlaylist(nextTitle, nextDescription)
    },
    pendingAttach: readPendingPlaylistAttach,
    clearPendingIfSame: clearPendingPlaylistAttachIfSame,
    capturedWorkStill: (pending) =>
      typeof w.prksCapturedWorkPanelStill === 'function' && w.prksCapturedWorkPanelStill(pending),
    addWorkToPlaylist: (playlistId, workId, still) => {
      if (typeof w.addWorkToPlaylist !== 'function') return Promise.resolve()
      return w.addWorkToPlaylist(playlistId, workId, still)
    },
    takeIndexCreateTabId: () =>
      typeof w.prksTakePlaylistIndexCreateTabId === 'function' ? w.prksTakePlaylistIndexCreateTabId() : '',
    returnToWorkModal: () => w.__prksReturnToWorkModalAfterPlaylist === true,
    closeModals: () => {
      w.closeModals?.()
    },
    navigate: (hash, options) => {
      w.prksNavigate?.(hash, options)
    },
    onError: async (message) => {
      saveError.value = message
    },
    // The dialog is closed by then, so an alert says it.
    onAttachFailed: (error) => {
      const reason = error instanceof Error ? error.message : ''
      void w.prksAlertMessage?.(
        t('createForms.playlist.attachFailed', { reason }).trim(),
        t('createForms.playlist.attachFailedTitle'),
      )
    },
  })
}

const onKeydown = createSubmitKeyHandler(['playlist-title'], () => void onSave())

function focusInitial(): void {
  focusInitialField('playlist-title')
}

// Every opening starts blank; the opener sets any pending attach itself.
useDialogLifecycle({ opened: resetFields, focusInitial })
</script>

<template>
  <div class="form-pane" @keydown="onKeydown">
    <p class="modal-helper">{{ t('createForms.playlist.intro') }}</p>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('common.field.title')"
      required
      for-id="playlist-title"
      :error="playlistError || null"
    >
      <input
        id="playlist-title"
        type="text"
        :placeholder="t('createForms.playlist.titlePlaceholder')"
        autocomplete="off"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="playlistError ? 'true' : undefined"
        @input="checkTitle"
      >
    </PrksField>
    <PrksField
      v-slot="{ labelledBy, describedBy }"
      :label="t('common.field.description')"
      for-id="playlist-description"
      :error="descriptionError"
    >
      <textarea
        id="playlist-description"
        class="textarea-sm"
        :placeholder="t('common.field.optionalDescription')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :aria-invalid="descriptionError ? 'true' : undefined"
        @input="checkDescription"
      ></textarea>
    </PrksField>
    <p
      id="playlist-error"
      class="folder-field-error"
      :class="{ hidden: !saveError }"
      role="alert"
    >{{ saveError }}</p>
  </div>
  <Teleport defer to="#playlist-modal-footer">
    <PrksButton
      id="save-playlist-btn"
      variant="primary"
      :busy="playlistBusy"
      :busy-label="t('createForms.playlist.creating')"
      @click="onSave"
    >{{ t('createForms.playlist.save') }}</PrksButton>
  </Teleport>
</template>
