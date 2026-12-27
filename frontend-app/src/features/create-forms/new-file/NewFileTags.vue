<script setup lang="ts">
import { t } from '../../../i18n'
import { nextTick, ref } from 'vue'
import { fieldValue, setFieldValue } from '../dom'
import PrksButton from '../../../components/PrksButton.vue'
import FilePickerOption from './FilePickerOption.vue'
import { keyIs, nameFilterKey } from '../../name-filter'
import { rankWithSimilar } from './rank-options'
import { useInlineCombobox } from './combobox'
import { alertMessage, loadList, runtime, type TagRow } from './runtime'
import { useNewFileState } from './state'

const state = useNewFileState()

interface TagOption {
  key: string
  tag: TagRow
  label: string
  added: boolean
  similar: boolean
}

const rows = ref<TagOption[]>([])
const createName = ref('')
const loading = ref(false)
const hasQuery = ref(false)
/** The shown rows answer an earlier query until this read lands: neither pick nor create acts on them. */
const pending = ref(false)
let renderSeq = 0

function attachedIds(): Set<string> {
  return new Set(state.tags.value.map((tag) => tag.id))
}

function attach(id: string, name: string): void {
  if (attachedIds().has(id)) return
  state.tags.value = state.tags.value.concat([{ id, name }])
}

async function render(): Promise<void> {
  const seq = ++renderSeq
  const w = runtime()
  const value = fieldValue('upload-tag-search').trim()
  const opening = state.currentOpening()
  hasQuery.value = !!value
  // Keep the previous choices on screen until this keystroke's list arrives.
  loading.value = !rows.value.length && !createName.value
  pending.value = true
  combobox.reveal()
  const all = await loadList(() => (w.fetchTags ? w.fetchTags() : Promise.resolve([])))
  if (seq !== renderSeq) return
  if (!combobox.open.value || !state.isOpening(opening)) return
  loading.value = false
  pending.value = false
  const attached = attachedIds()
  const name = (tag: TagRow) => String(tag.name || '')
  // Names and aliases are one identity namespace: Create stays on offer until one has this exact spelling.
  const exact = (tag: TagRow) => w.prksTagExactMatch?.(tag, value) === true
  const aliasesOf = (tag: TagRow) => (Array.isArray(tag.aliases) ? tag.aliases.map(String) : [])
  const key = nameFilterKey(value)
  const named = (tag: TagRow) => [name(tag), ...aliasesOf(tag)].some(text => keyIs(nameFilterKey(text), key))
  const matches = all.filter(tag => (attached.has(tag.id) ? !!key && named(tag) : w.prksTagMatchesQuery?.(tag, value) === true))
  createName.value = value && !all.some(exact) ? value : ''
  const open = all.filter(tag => !attached.has(tag.id))
  rows.value = rankWithSimilar(open, matches, value, name, aliasesOf).slice(0, 40).map(({ item: tag, similar }) => ({
    key: tag.id,
    tag,
    label: w.prksTagComboboxLabel?.(tag, value) ?? name(tag),
    added: attached.has(tag.id),
    similar,
  }))
  if (!createName.value && rows.value.length === 0) {
    combobox.hide()
    return
  }
  combobox.shown()
}

const combobox = useInlineCombobox('upload-tag-search', 'upload-tag-results', {
  onOpen: () => void render(),
  enterCreates: true,
})

function blur(): void {
  renderSeq += 1
  combobox.onBlur()
}

function clearSearch(): void {
  setFieldValue('upload-tag-search', '')
  const input = document.getElementById('upload-tag-search')
  if (document.activeElement === input) void render()
  else input?.focus()
}

function pick(row: TagOption): void {
  if (pending.value) return
  attach(row.tag.id, String(row.tag.name || ''))
  setFieldValue('upload-tag-search', '')
  combobox.hide()
}

/** Tag names being created in this opening: a repeat press is ignored. */
const creating = new Set<string>()

function create(): void {
  const name = createName.value
  if (!name || pending.value) return
  const key = name.toLowerCase()
  if (creating.has(key)) return
  creating.add(key)
  const w = runtime()
  // A create that outlives its opening must never touch the next form.
  const opening = state.currentOpening()
  const stillApplies = () => state.isOpening(opening)
  // Create File waits for this, so the Work is created with the tag or not at all.
  void state.trackQuickCreate(
    (async () => {
      try {
        const known = await loadList(w.fetchTags)
        if (typeof w.prksCreateTagDurably !== 'function') throw new Error(t('createForms.tags.createFailed'))
        const created = await w.prksCreateTagDurably({ name, color: '#6d6cf7' }, known)
        if (!stillApplies()) return false
        attach(created.entity_id, name)
        if (fieldValue('upload-tag-search').trim() === name) {
          renderSeq += 1
          setFieldValue('upload-tag-search', '')
          combobox.hide()
        } else if (combobox.open.value && document.activeElement === document.getElementById('upload-tag-search')) {
          void render()
        }
        return true
      } catch (error) {
        if (!stillApplies()) return false
        const message =
          typeof w.prksTagVocabularyMessage === 'function'
            ? w.prksTagVocabularyMessage(error, 'create')
            : t('createForms.tags.createFailed')
        await alertMessage(message, t('common.dialogTitle.couldNotSave'))
        return false
      } finally {
        if (stillApplies()) creating.delete(key)
      }
    })(),
  )
}

function remove(idx: number): void {
  state.tags.value = state.tags.value.filter((_tag, i) => i !== idx)
  void nextTick(() => document.getElementById('upload-tag-search')?.focus())
}

function reset(): void {
  // A catalogue answer for the last opening must not reopen this list.
  renderSeq += 1
  creating.clear()
  rows.value = []
  createName.value = ''
  hasQuery.value = false
  loading.value = false
  pending.value = false
  setFieldValue('upload-tag-search', '')
  combobox.hideNow()
}

defineExpose({ reset, close: combobox.close })
</script>

<template>
  <div id="work-upload-tags-block" class="prks-field">
    <p class="tag-add-field__caption">{{ t('createForms.tags.label') }}</p>
    <div class="tag-add-shell combobox-container tag-add-shell--flush prks-file-picker">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="upload-tag-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('createForms.tags.placeholder')"
          maxlength="300"
          autocomplete="off"
          :aria-label="t('createForms.tags.search')"
          @focus="combobox.cancelBlur(); render()"
          @input="render()"
          @click="!combobox.open.value && render()"
          @blur="blur"
        >
        <PrksButton
          class="prks-file-picker__clear"
          variant="ghost"
          icon="x"
          :compact-label="t('common.clearSearch')"
          @mousedown.prevent
          @click="clearSearch"
        />
      </div>
      <div
        id="upload-tag-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: combobox.hidden.value, 'is-open': combobox.open.value }"
      >
        <div v-if="loading" class="result-item no-results">{{ t('common.status.loading') }}</div>
        <div
          v-for="(row, index) in rows"
          :key="row.key"
          class="result-item"
          :aria-disabled="pending || undefined"
          @mousedown.left.prevent="pick(row)"
        >
          <FilePickerOption
            :icon="row.added ? 'check' : 'tag'"
            :label="row.label"
            :detail="row.added ? t('createForms.tags.alreadyAdded') : undefined"
            :similar="row.similar"
            :enter="!pending && index === 0 && hasQuery"
          />
        </div>
        <div
          v-if="createName"
          class="result-item result-item--create"
          :aria-disabled="pending || undefined"
          @mousedown.left.prevent="create"
        >
          <FilePickerOption icon="plus" :label="t('createForms.tags.createRow', { name: createName })" :enter="!pending && !rows.length" />
        </div>
      </div>
    </div>
    <div id="upload-tags-list" class="tag-cloud work-tags-list">
      <span v-if="state.tags.value.length === 0" class="status-chip-list__empty">{{ t('createForms.tags.none') }}</span>
      <span v-for="(tag, idx) in state.tags.value" :key="tag.id" class="tag work-tag-chip">{{ tag.name }}
        <input type="hidden" data-prks-count data-upload-tag-id :value="tag.id">
        <button
          type="button"
          class="work-tag-remove"
          :title="t('common.action.remove')"
          :aria-label="t('createForms.tags.remove', { name: tag.name })"
          @click="remove(idx)"
        >&times;</button></span>
    </div>
  </div>
</template>
