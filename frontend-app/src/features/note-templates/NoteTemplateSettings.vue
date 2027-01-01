<script setup lang="ts">
import { nextTick, reactive, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { PrksApiError } from '../../api/http'
import type { NoteTemplate } from '../../api/note-templates'
import { settingsActiveCategory, settingsOpenCount } from '../settings/navigation'
import SettingsSwitch from '../settings/SettingsSwitch.vue'
import {
  changeNoteTemplate, noteTemplateCreator, offersBuiltIn, removeNoteTemplate, setOffersBuiltIn, templateFailure,
  useNoteTemplates,
} from './records'
import { TEMPLATE_FIELDS } from './templates'

// Settings mounts hidden with the page.
const { templates, loading, failed, retry } = useNoteTemplates(
  () => settingsOpenCount.value > 0 && settingsActiveCategory.value === 'reading')
const { create, startOver } = noteTemplateCreator()

/** `held` is the version that the form started from; null for a new template. */
const form = reactive({ open: false, held: null as NoteTemplate | null, name: '', body: '' })
const busy = ref(false)
const error = shallowRef<LiveText>(NO_TEXT)
const fields = TEMPLATE_FIELDS.map((field) => `{{${field}}}`).join(' ')

async function edit(held: NoteTemplate | null): Promise<void> {
  Object.assign(form, { open: true, held, name: held?.name ?? '', body: held?.body ?? '' })
  error.value = NO_TEXT
  startOver()
  await nextTick()
  document.getElementById('prks-note-template-name')?.focus()
}

async function close(): Promise<void> {
  form.open = false
  await nextTick()
  document.getElementById('prks-note-template-add')?.focus()
}

async function save(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = NO_TEXT
  const input = { name: form.name.trim(), body: form.body }
  try {
    await (form.held ? changeNoteTemplate(form.held, input) : create(input))
    await close()
  } catch (failure) {
    error.value = templateFailure(failure)
    if (!(failure instanceof PrksApiError && failure.code === 'revision_conflict')) return
    // The message tells about the newer version. The next Save starts from it.
    const { data } = await retry()
    const newer = data?.find(({ id }) => id === form.held?.id)
    if (newer) form.held = newer
  } finally {
    busy.value = false
  }
}

async function remove({ id, name }: NoteTemplate): Promise<void> {
  const sure = await window.prksConfirmDestructive?.({
    title: t('settings.reading.templates.confirmTitle'),
    message: t('settings.reading.templates.confirmMessage', { name }),
    confirmLabel: t('settings.reading.templates.confirmLabel'),
  })
  if (!sure || busy.value) return
  busy.value = true
  error.value = NO_TEXT
  try {
    await removeNoteTemplate(id)
    if (form.held?.id === id) form.open = false
    document.getElementById('prks-note-template-add')?.focus()
  } catch (failure) {
    error.value = templateFailure(failure)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="note-template-settings" data-prks-edit>
    <h5 id="prks-settings-note-templates" class="note-template-settings__title" tabindex="-1">{{ t('settings.reading.templates.title') }}</h5>
    <p class="prks-settings-hint">{{ t('settings.reading.templates.hint') }}</p>
    <SettingsSwitch
      id="prks-setting-note-templates"
      icon="layout-template"
      :on="offersBuiltIn"
      :label="t('settings.reading.templates.builtIn')"
      labelled-by="prks-lbl-note-templates"
      described-by="prks-hint-note-templates"
      @click="setOffersBuiltIn(!offersBuiltIn)"
    >{{ t('settings.reading.templates.builtInHint') }}</SettingsSwitch>
    <h6 class="note-template-settings__title">{{ t('settings.reading.templates.own') }}</h6>
    <p class="prks-settings-hint">{{ t('settings.reading.templates.ownHint') }}</p>
    <div v-if="failed" class="note-template-settings__row">
      <PrksInlineMessage tone="error">{{ t('work.notes.templates.loadFailed') }}</PrksInlineMessage>
      <PrksButton size="sm" icon="refresh-cw" @click="retry()">{{ t('common.action.retry') }}</PrksButton>
    </div>
    <p v-else-if="!templates.length" class="meta-row">{{ loading ? t('settings.reading.templates.loading') : t('settings.reading.templates.empty') }}</p>
    <ul v-if="templates.length" class="note-template-settings__list">
      <li v-for="template in templates" :key="template.id" class="note-template-settings__row">
        <span class="note-template-settings__name">{{ template.name }}</span>
        <PrksButton size="sm" variant="ghost" icon="pencil" :disabled="busy" :compact-label="t('settings.reading.templates.edit', { name: template.name })" @click="edit(template)" />
        <PrksButton size="sm" variant="quiet-danger" icon="trash-2" :disabled="busy" :compact-label="t('settings.reading.templates.delete', { name: template.name })" @click="remove(template)" />
      </li>
    </ul>
    <form v-if="form.open" class="note-template-settings__form" @submit.prevent="save">
      <PrksField for-id="prks-note-template-name" :label="t('settings.reading.templates.name')">
        <input id="prks-note-template-name" v-model="form.name" :readonly="busy" class="prks-input" type="text" maxlength="80" autocomplete="off">
      </PrksField>
      <PrksField for-id="prks-note-template-text" :label="t('settings.reading.templates.text')" :help="t('settings.reading.templates.fields', { fields })">
        <textarea id="prks-note-template-text" v-model="form.body" :readonly="busy" class="prks-input" rows="10"></textarea>
      </PrksField>
    </form>
    <PrksInlineMessage v-if="error()" tone="error" status>{{ error() }}</PrksInlineMessage>
    <div class="note-template-settings__row">
      <template v-if="form.open">
        <PrksButton variant="primary" :busy="busy" :disabled="!form.name.trim() || !form.body.trim()" @click="save">{{ t('common.action.save') }}</PrksButton>
        <PrksButton :disabled="busy" @click="close">{{ t('common.action.cancel') }}</PrksButton>
      </template>
      <PrksButton v-else id="prks-note-template-add" icon="plus" @click="edit(null)">{{ t('settings.reading.templates.add') }}</PrksButton>
    </div>
  </section>
</template>

<style scoped>
.note-template-settings { display: grid; gap: var(--space-sm); margin-top: var(--space-lg); }
.note-template-settings > * { margin: 0; }
.note-template-settings__title { font-size: var(--text-md); font-weight: var(--weight-semibold); }
.note-template-settings__title:focus { outline: none; }
.note-template-settings__list { padding: 0; list-style: none; }
.note-template-settings__list > li { padding: var(--space-xs) 0; border-bottom: 1px solid var(--border); }
.note-template-settings__row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); }
.note-template-settings__name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.note-template-settings__form { display: grid; gap: var(--space-sm); }
.note-template-settings__form textarea { width: 100%; font-family: var(--font-family-mono); resize: vertical; }
</style>
