<script setup lang="ts">
/**
 * Settings → Export → Citation style: the Library's imported styles (Citation V1, #41).
 *
 * `Import .csl style…` reads a file the owner picks and sends its text to
 * PRKS, which checks it (`backend/domain/works/custom_citation_styles.py`)
 * and says why when it refuses one. Each imported style has a Delete with
 * the destructive confirm; deleting the Library's style makes the Library
 * use the default again, and a file that used it is cited in the Library's
 * style. The links point to where styles come from. The list is read each
 * time the Export category is shown.
 *
 * An import PRKS did not answer may have stored the style (#822). It is held
 * with its request key and text: Retry, or picking the same file again, sends
 * them again, and PRKS stores the style at most once. Another file, or leaving
 * Settings, closes the key first.
 */
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import {
  MAX_CSL_BYTES, closeStyleImport, deleteImportedStyle, importStyle, type ImportedStyleSummary,
} from '../../api/citation-styles'
import { PrksApiError } from '../../api/http'
import { requestFailureText } from '../../api/failure-text'
import { newRequestId } from '../../api/request-id'
import { sendKeyedOnce, type KeyedAttempt } from '../../api/request-outcomes'
import { importedStyles, loadImportedStyles } from '../citations/styles'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { clearDialogLifecycle, setDialogLifecycle, type DialogLifecycle } from '../../modal/dialogs'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'

const emit = defineEmits<{
  /** An import or a delete finished, so the style picker may need to read the settings again. */
  changed: [deleted: string | null]
}>()

const fileInput = ref<HTMLInputElement | null>(null)
const busy = ref(false)
const helpOpen = ref(false)
const deleting = ref('')
const status = shallowRef<LiveText>(NO_TEXT)
const error = shallowRef<LiveText>(NO_TEXT)
const reloading = ref(false)
const listError = shallowRef<LiveText>(NO_TEXT)
/** The import PRKS did not answer, and the name of its file. */
const held = shallowRef<{ attempt: KeyedAttempt<string>; file: string } | null>(null)
/** Each attempt's close: callers share one in flight, and a settled answer is kept. */
const closings = new WeakMap<KeyedAttempt<string>, Promise<ImportedStyleSummary | null>>()

function messageOf(caught: unknown): LiveText {
  return requestFailureText(caught, () => t('settings.export.imported.unreachable'))
}

// Retrying the list must not replay an unconfirmed file import.
async function reloadList(event: MouseEvent): Promise<void> {
  if (reloading.value) return
  const button = event.currentTarget
  reloading.value = true
  listError.value = NO_TEXT
  try {
    await refresh()
    if (!listError.value() && document.activeElement === button) {
      document.getElementById('prks-citation-style')?.focus()
    }
  } finally {
    reloading.value = false
  }
}

async function refresh(): Promise<void> {
  try {
    await loadImportedStyles(true)
    listError.value = NO_TEXT
  } catch {
    listError.value = () => t('settings.export.imported.listFailed')
  }
}

/** The file's text, or null when it is not UTF-8 (`File.text()` would replace the bytes it cannot read). */
async function utf8Text(file: File): Promise<string | null> {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    return null
  }
}

function choose(): void {
  fileInput.value?.click()
}

async function imported(style: ImportedStyleSummary): Promise<void> {
  status.value = () => t('settings.export.imported.done', { title: style.title })
  await refresh()
  emit('changed', null)
}

/** The attempt's close outcome. A close that fails is forgotten, so the next caller asks again. */
function closeOnce(attempt: KeyedAttempt<string>): Promise<ImportedStyleSummary | null> {
  const known = closings.get(attempt)
  if (known) return known
  const closing = closeStyleImport(attempt.key)
  closings.set(attempt, closing)
  closing.catch(() => {
    if (closings.get(attempt) === closing) closings.delete(attempt)
  })
  return closing
}

/** True when no import is held any more. Only the import still held shows its outcome. */
async function closeHeld(): Promise<boolean> {
  const current = held.value
  if (!current) return true
  let made: ImportedStyleSummary | null
  try {
    made = await closeOnce(current.attempt)
  } catch {
    if (held.value === current) error.value = () => t('settings.export.imported.unconfirmed', { file: current.file })
    return false
  }
  if (held.value !== current) {
    if (made) {
      await refresh()
      emit('changed', null)
    }
    return true
  }
  held.value = null
  error.value = NO_TEXT
  if (made) await imported(made)
  else error.value = () => t('settings.export.imported.notStored', { file: current.file })
  return true
}

/** The Settings opening that was closed last. Openings count up: every earlier one is closed too. */
let closedOpening = -1

/** The answer of the attempt's close once it settles: undefined when none ran or it failed. */
async function closeAnswer(attempt: KeyedAttempt<string>): Promise<ImportedStyleSummary | null | undefined> {
  const closing = closings.get(attempt)
  return closing ? closing.catch(() => undefined) : undefined
}

async function send(csl: string, file: string): Promise<void> {
  const prior = held.value?.attempt ?? null
  // Once a close answers for the held import, closeHeld reports it and no resend may reopen it.
  if (prior && await closeAnswer(prior) !== undefined) return
  const opening = settingsOpenCount.value
  const sent = await sendKeyedOnce(prior, csl, {
    send: importStyle, close: (key) => (prior ? closeOnce(prior) : closeStyleImport(key)), newKey: newRequestId,
  })
  if (sent.status === 'unconfirmed') {
    if (prior && await closeAnswer(prior) !== undefined) return
    held.value = { attempt: sent.attempt, file }
    if (closedOpening >= opening) {
      void closeHeld()
      return
    }
    error.value = sent.refusal == null
      ? () => t('settings.export.imported.unconfirmed', { file })
      : messageOf(sent.refusal)
    return
  }
  held.value = null
  if (sent.status === 'refused') error.value = messageOf(sent.error)
  else await imported(sent.answer)
}

/** True when a close stored the import that was held as the file was picked, and the file is its text. */
async function storedByClose(before: typeof held.value, text: string): Promise<boolean> {
  if (before?.attempt.input !== text) return false
  return (await closeAnswer(before.attempt)) != null
}

async function onFile(event: Event): Promise<void> {
  const input = event.target instanceof HTMLInputElement ? event.target : null
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (!file) return
  status.value = NO_TEXT
  error.value = NO_TEXT
  if (file.size > MAX_CSL_BYTES) {
    error.value = () => t('settings.export.imported.tooLarge')
    return
  }
  busy.value = true
  const before = held.value
  try {
    const text = await utf8Text(file)
    if (text === null) {
      error.value = () => t('settings.export.imported.notUtf8')
      return
    }
    // The same file again is the held import: its key keeps PRKS from storing it twice.
    if (held.value?.attempt.input === text) await send(text, file.name)
    else if (await storedByClose(before, text)) return
    else if (await closeHeld()) {
      error.value = NO_TEXT
      await send(text, file.name)
    }
  } catch (caught) {
    error.value = messageOf(caught)
  } finally {
    busy.value = false
  }
}

async function retry(): Promise<void> {
  const current = held.value
  if (!current || busy.value) return
  status.value = NO_TEXT
  error.value = NO_TEXT
  busy.value = true
  try {
    await send(current.attempt.input, current.file)
  } catch (caught) {
    error.value = messageOf(caught)
  } finally {
    busy.value = false
  }
}

async function confirmDelete(title: string): Promise<boolean> {
  const confirm = window.prksConfirmDestructive
  if (typeof confirm !== 'function') return false
  return confirm({
    title: t('settings.export.imported.confirmTitle'),
    message: t('settings.export.imported.confirmMessage', { title }),
    confirmLabel: t('settings.export.imported.confirmLabel'),
  })
}

async function remove(id: string, title: string): Promise<void> {
  if (deleting.value || !(await confirmDelete(title))) return
  status.value = NO_TEXT
  error.value = NO_TEXT
  deleting.value = id
  try {
    await deleteImportedStyle(id)
  } catch (caught) {
    // Already gone is what the delete wanted.
    if (!(caught instanceof PrksApiError && caught.status === 404)) {
      error.value = messageOf(caught)
      deleting.value = ''
      return
    }
  }
  deleting.value = ''
  await refresh()
  emit('changed', id)
}

// The Settings shell hides instead of unmounting, and every closeModals hides it.
const settingsClosed: DialogLifecycle = {
  closed: () => {
    closedOpening = settingsOpenCount.value
    void closeHeld()
  },
}
setDialogLifecycle('settings-modal', settingsClosed)

onBeforeUnmount(() => {
  clearDialogLifecycle('settings-modal', settingsClosed)
  const current = held.value
  if (current) void closeOnce(current.attempt).catch(() => undefined)
})

// Read when the Export category is shown, not when Settings mounts hidden at startup.
watch(settingsActiveCategory, (category) => {
  if (category === 'export') void refresh()
}, { immediate: true })
</script>

<template>
  <div class="prks-imported-styles" data-prks-role="imported-citation-styles">
    <div v-if="importedStyles.length" class="prks-imported-styles__list" role="list" :aria-label="t('settings.export.imported.list')">
      <div v-for="style in importedStyles" :key="style.id" class="prks-setting-row" role="listitem" :data-prks-style-id="style.id">
        <div class="prks-setting-row__text">
          <span class="prks-setting-row__label">{{ style.label }}</span>
        </div>
        <PrksButton
          size="sm"
          variant="quiet-danger"
          :disabled="deleting !== ''"
          :aria-busy="deleting === style.id ? 'true' : undefined"
          :aria-label="t('settings.export.imported.deleteNamed', { name: style.label })"
          @click="remove(style.id, style.label)"
        >{{ t(deleting === style.id ? 'settings.export.imported.deleting' : 'settings.export.imported.delete') }}</PrksButton>
      </div>
    </div>
    <label for="prks-import-citation-style-file" class="prks-sr-only" aria-hidden="true">{{ t('settings.export.imported.fileLabel') }}</label>
    <input
      id="prks-import-citation-style-file"
      ref="fileInput"
      type="file"
      accept=".csl,application/vnd.citationstyles.style+xml,application/xml,text/xml"
      class="prks-sr-only"
      tabindex="-1"
      aria-hidden="true"
      data-prks-role="import-citation-style-file"
      @change="onFile"
    >
    <div class="prks-imported-styles__actions">
      <PrksButton
        icon="upload"
        data-prks-role="import-citation-style"
        :disabled="busy"
        :aria-busy="busy ? 'true' : undefined"
        @click="choose"
      >{{ t(busy ? 'settings.export.imported.importing' : 'settings.export.imported.import') }}</PrksButton>
      <PrksButton
        v-if="held"
        icon="refresh-cw"
        data-prks-role="retry-citation-style-import"
        :disabled="busy"
        @click="retry"
      >{{ t('settings.export.imported.retry') }}</PrksButton>
      <PrksDisclosureButton
        variant="ghost"
        controls="prks-csl-help"
        :expanded="helpOpen"
        @click="helpOpen = !helpOpen"
      >
        <PrksIcon class="prks-btn__icon" name="circle-help" size="nav" />
        {{ t('settings.export.imported.help') }}
      </PrksDisclosureButton>
    </div>
    <div v-show="helpOpen" id="prks-csl-help">
      <I18nText tag="p" class="prks-settings-hint" keypath="settings.export.imported.hint">
        <template #repository>
          <a href="https://www.zotero.org/styles" target="_blank" rel="noopener noreferrer">{{ t('settings.export.imported.repository') }}</a>
        </template>
        <template #editor>
          <a href="https://editor.citationstyles.org/visualEditor/" target="_blank" rel="noopener noreferrer">{{ t('settings.export.imported.editor') }}</a>
        </template>
      </I18nText>
    </div>
    <p v-if="status()" class="prks-settings-hint">{{ status() }}</p>
    <p v-if="error()" class="prks-settings-hint prks-inline-message--error">{{ error() }}</p>
    <div v-if="listError() || reloading" class="prks-imported-styles__actions">
      <p class="prks-settings-hint prks-inline-message--error">{{ listError() }}</p>
      <PrksButton
        id="prks-csl-reload"
        icon="refresh-cw"
        :aria-busy="reloading"
        :aria-disabled="reloading"
        @click="reloadList"
      >{{ reloading ? t('common.status.loading') : t('settings.export.imported.reload') }}</PrksButton>
    </div>
    <p class="prks-sr-only" role="status">{{ status() }}</p>
    <p class="prks-sr-only" role="alert">{{ [error(), listError()].filter(Boolean).join(' ') }}</p>
  </div>
</template>
