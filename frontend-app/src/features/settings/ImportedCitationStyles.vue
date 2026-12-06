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
 */
import { ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { MAX_CSL_BYTES, deleteImportedStyle, importStyle } from '../../api/citation-styles'
import { PrksApiError, serverExplanation } from '../../api/http'
import { importedStyles, loadImportedStyles } from '../citations/styles'
import { settingsActiveCategory } from './navigation'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'

const emit = defineEmits<{
  /** An import or a delete finished, so the style picker may need to read the settings again. */
  changed: [deleted: string | null]
}>()

const fileInput = ref<HTMLInputElement | null>(null)
const busy = ref(false)
const deleting = ref('')
const status = shallowRef<LiveText>(NO_TEXT)
const error = shallowRef<LiveText>(NO_TEXT)
const listError = shallowRef<LiveText>(NO_TEXT)

function messageOf(caught: unknown): string {
  if (caught instanceof PrksApiError && caught.status >= 400 && caught.status < 500 && serverExplanation(caught)) return serverExplanation(caught)
  return t('settings.export.imported.unreachable')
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
  try {
    const text = await utf8Text(file)
    if (text === null) {
      error.value = () => t('settings.export.imported.notUtf8')
      return
    }
    const imported = await importStyle(text)
    status.value = () => t('settings.export.imported.done', { title: imported.title })
    await refresh()
    emit('changed', null)
  } catch (caught) {
    error.value = () => messageOf(caught)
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
      error.value = () => messageOf(caught)
      deleting.value = ''
      return
    }
  }
  deleting.value = ''
  await refresh()
  emit('changed', id)
}

// Read when the Export category is shown, not when Settings mounts hidden at startup.
watch(settingsActiveCategory, (category) => {
  if (category === 'export') void refresh()
}, { immediate: true })
</script>

<template>
  <div class="prks-imported-styles" data-prks-role="imported-citation-styles">
    <I18nText tag="p" class="prks-settings-hint" keypath="settings.export.imported.hint">
      <template #repository>
        <a href="https://www.zotero.org/styles" target="_blank" rel="noopener noreferrer">{{ t('settings.export.imported.repository') }}</a>
      </template>
      <template #editor>
        <a href="https://editor.citationstyles.org/visualEditor/" target="_blank" rel="noopener noreferrer">{{ t('settings.export.imported.editor') }}</a>
      </template>
    </I18nText>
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
    <PrksButton
      data-prks-role="import-citation-style"
      :disabled="busy"
      :aria-busy="busy ? 'true' : undefined"
      @click="choose"
    >{{ t(busy ? 'settings.export.imported.importing' : 'settings.export.imported.import') }}</PrksButton>
    <p v-if="status()" class="prks-settings-hint" role="status">{{ status() }}</p>
    <p v-if="error()" class="prks-settings-hint prks-inline-message--error" role="alert">{{ error() }}</p>
    <p v-if="listError()" class="prks-settings-hint prks-inline-message--error" role="alert">{{ listError() }}</p>
  </div>
</template>
