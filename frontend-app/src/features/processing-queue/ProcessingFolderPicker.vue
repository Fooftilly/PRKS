<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import LookIcon from '../looks/LookIcon.vue'
import { rankByNameThenPath } from '../create-forms/parent-options'
import { sameSpelling } from '../name-filter'
import type { ProcessingQueueOption } from './queue'

const props = defineProps<{
  id: string
  folders: ProcessingQueueOption[]
  value: string
  recent?: string
  disabled: boolean
  /** Its own label, and what no choice means there. */
  label?: string
  none?: string
  /** A new folder can be named here. `title` is one that the caller has not made yet. */
  creatable?: boolean
  title?: string
}>()
const emit = defineEmits<{ choose: [id: string]; create: [title: string] }>()
const trigger = ref<InstanceType<typeof PrksButton> | null>(null)
const search = ref<HTMLInputElement | null>(null)
const results = ref<HTMLElement | null>(null)
const open = ref(false)
const query = ref('')
const focused = ref(0)
const current = computed(() => !props.value ? undefined : props.folders.find(row => row.value === props.value))
const fieldLabel = computed(() => props.label ?? t('processing.card.folder'))
const newTitle = computed(() => {
  const typed = query.value.trim()
  const taken = [props.none ?? '', ...props.folders.filter(row => !row.path).map(row => row.label)]
  return props.creatable && typed && !taken.some(name => sameSpelling(name, typed)) ? typed : ''
})
const recent = computed(() => !props.recent || props.recent === props.value ? undefined : props.folders.find(row => row.value === props.recent))

const matches = computed(() => rankByNameThenPath(props.folders, query.value, row => row.label, row => row.path ?? ''))

function close(): void {
  focused.value = 0
  open.value = false
  query.value = ''
}
watch(() => props.disabled, disabled => { if (disabled) close() })
watch(query, () => {
  focused.value = 0
  if (results.value) results.value.scrollTop = 0
  // The same rows can come back for a new query; the shared combobox holds Enter until it hears of a render.
  const input = search.value
  const epoch = input ? window.prksComboboxRenderEpoch?.(input) : undefined
  if (input && epoch != null) void nextTick(() => window.prksComboboxRendered?.(input, epoch))
})
watch([search, results], ([input, list], _, onCleanup) => {
  if (input && list && window.prksBindComboboxKeys) onCleanup(window.prksBindComboboxKeys(input, list, { onEscape: dismiss }))
}, { flush: 'post' })

function focusResult(index: number): void {
  const buttons = results.value?.querySelectorAll('button')
  if (!buttons?.length) return
  buttons[(index + buttons.length) % buttons.length]?.focus()
}

async function toggle(event: MouseEvent): Promise<void> {
  if (open.value) return close()
  open.value = true
  await nextTick()
  // Opening on a phone should allow browsing without raising the keyboard.
  if (event.detail === 0 || !window.matchMedia('(any-pointer: coarse)').matches) {
    if (search.value) search.value.focus()
    else focusResult(0)
  }
}

function choose(value: string): void {
  if (props.disabled) return
  emit('choose', value)
  close()
  trigger.value?.focus()
}

function create(): void {
  if (props.disabled || !newTitle.value) return
  emit('create', newTitle.value)
  close()
  trigger.value?.focus()
}

function pick(event: MouseEvent, value: string): void {
  // Any button keeps focus in the search field; only the primary button picks.
  event.preventDefault()
  if (event.button === 0) choose(value)
}

function dismiss(): void {
  close()
  trigger.value?.focus()
}

function escape(event: KeyboardEvent): void {
  if (!open.value || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  dismiss()
}
</script>

<template>
  <div class="folder-picker" @keydown.esc="escape">
    <PrksField v-slot="{ labelledBy, describedBy }" :for-id="id" :label="fieldLabel">
      <div class="folder-picker__row">
        <PrksButton
          :id="id" ref="trigger" :value="value" data-field="target_folder_id"
          :aria-labelledby="labelledBy + ' ' + id + '-value'" :aria-describedby="describedBy" :aria-expanded="open"
          :aria-controls="open ? id + '-options' : undefined" :disabled="disabled || !(folders.length || creatable)"
          @click="toggle"
        >
          <LookIcon v-bind="current?.look" fallback="folder" size="nav" />
          <span :id="id + '-value'" class="folder-picker__name">
            {{ title || (current ? current.label : value ? t('processing.card.unknownFolder') : none ?? t('processing.card.noFolder')) }}
            <span v-if="title" class="folder-picker__path">{{ t('processing.citation.newFolder') }}</span>
            <span v-if="current && current.path" class="folder-picker__path">{{ current.path }}</span>
          </span>
          <PrksIcon :name="open ? 'chevron-up' : 'chevron-down'" size="nav" />
        </PrksButton>
        <PrksButton
          v-if="value || title" icon="x" :compact-label="t('processing.card.clearFolder')" :disabled="disabled"
          data-processing-folder-clear @click="choose('')"
        />
      </div>
    </PrksField>
    <div v-if="open" :id="id + '-options'" class="folder-picker__panel">
      <template v-if="creatable || folders.length > 6">
        <input
          ref="search" v-model="query" type="search" autocomplete="off"
          data-processing-folder-query :placeholder="creatable ? t('processing.citation.findOrName') : t('processing.card.findFolder')"
          :aria-label="creatable ? t('processing.citation.findOrName') : t('processing.card.findFolder')"
          :disabled="disabled" @keydown.enter.prevent
        >
        <div ref="results" class="processing-folder-matches" :aria-label="fieldLabel">
          <div
            v-for="choice in matches" :key="choice.value" class="result-item" :data-folder-option="choice.value"
            :aria-current="choice.value === value ? 'true' : undefined" @mousedown="pick($event, choice.value)"
          >
            <PrksIcon v-if="choice.value === value" name="check" size="nav" />
            <LookIcon v-else v-bind="choice.look" fallback="folder" size="nav" />
            <span class="folder-picker__name">
              {{ choice.label }}
              <span v-if="choice.path" class="folder-picker__path">{{ choice.path }}</span>
            </span>
          </div>
          <div v-if="!matches.length" class="result-item no-results">{{ t('common.noResults') }}</div>
        </div>
        <PrksButton v-if="newTitle" variant="secondary" icon="folder-plus" :disabled="disabled" data-processing-folder-create @click="create">
          {{ t('createForms.newFile.createFolderNamed', { title: newTitle }) }}
        </PrksButton>
      </template>
      <div v-else ref="results" class="processing-folder-matches">
        <PrksButton
          v-for="(choice, index) in matches" :key="choice.value" :data-folder-option="choice.value"
          variant="ghost" :icon="choice.value === value ? 'check' : undefined" :aria-pressed="choice.value === value"
          :tabindex="index === Math.min(focused, matches.length - 1) ? 0 : -1"
          :disabled="disabled" @focus="focused = index" @click="choose(choice.value)"
          @keydown.down.prevent="focusResult(index + 1)"
          @keydown.up.prevent="focusResult(index - 1)"
        >
          <LookIcon v-if="choice.value !== value" v-bind="choice.look" fallback="folder" size="nav" />
          <span class="folder-picker__name">
            {{ choice.label }}
            <span v-if="choice.path" class="folder-picker__path">{{ choice.path }}</span>
          </span>
        </PrksButton>
      </div>
      <span class="prks-sr-only" role="status">{{ matches.length ? '' : t('common.noResults') }}</span>
    </div>
    <PrksButton
      v-if="recent && !open && !title" variant="ghost" icon="rotate-ccw" :disabled="disabled"
      class="processing-recent-folder" @click="choose(recent.value)"
    >
      <span class="folder-picker__name">
        {{ t('processing.card.reuseFolder', { name: recent.label }) }}
        <span v-if="recent.path" class="folder-picker__path">{{ recent.path }}</span>
      </span>
    </PrksButton>
  </div>
</template>

<style scoped>
.folder-picker, .folder-picker__panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-xs);
}
.folder-picker__row { display: flex; gap: var(--space-xs); }
.folder-picker .prks-btn {
  justify-content: flex-start;
  text-align: start;
  white-space: normal;
  height: auto;
  padding-block: var(--space-xs);
  min-width: 0;
  overflow-wrap: anywhere;
}
.folder-picker [data-field], .folder-picker__name { flex: 1; min-width: 0; }
.folder-picker__name { font-weight: var(--weight-semibold); color: var(--text-primary); }
.folder-picker__path {
  display: block;
  font-size: var(--text-sm);
  font-weight: var(--weight-normal);
  color: var(--text-secondary);
}
.folder-picker input {
  width: 100%;
  max-width: none;
  min-height: var(--control-height-md);
  padding: 0 var(--space-sm);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-md);
}
.processing-folder-matches {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  max-height: min(15rem, 35dvh);
  overflow: auto;
  border: 1px solid var(--border);
}
.processing-folder-matches .prks-btn { outline-offset: -2px; }
.processing-folder-matches .result-item {
  display: flex;
  align-items: flex-start;
  gap: var(--space-xs);
  padding: var(--space-xs) var(--space-sm);
  overflow-wrap: anywhere;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .folder-picker :is(.prks-btn, input, .result-item) { min-height: 44px; }
  .folder-picker [data-processing-folder-clear] { min-width: 44px; justify-content: center; }
}
</style>
