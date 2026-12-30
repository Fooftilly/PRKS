<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { settingsOpenCount } from './navigation'
import HighlightChip from '../work/HighlightChip.vue'
import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_ICONS,
  highlightMeanings,
  highlightMeaningsRead,
  MAX_MEANINGS,
  MEANING_NAME_MAX,
  readHighlightMeanings,
  saveHighlightMeanings,
  standardName,
  type HighlightColor,
  type HighlightIcon,
  type HighlightMeaning,
} from '../work/highlight-meanings'

const props = defineProps<{ owns: boolean }>()

const SAVE_DELAY_MS = 450
const colors = Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]
const icons = Object.keys(HIGHLIGHT_ICONS) as HighlightIcon[]
// The Settings search finds a section by an id of this form.
const id = 'prks-settings-highlights'

const rows = ref<HighlightMeaning[]>([])
const state = ref<'idle' | 'saving' | 'saved' | 'failed'>('idle')
const unread = ref(false)
const opened = ref('')
const removed = ref<{ row: HighlightMeaning; at: number } | null>(null)
const root = ref<HTMLElement | null>(null)
let revision = 0
let written = 0
let running = false
let timer = 0

// Another tab or a later read changes the list; what is typed here and not saved yet stays.
watch(highlightMeanings, (list) => {
  if (revision === written) rows.value = list.map((row) => ({ ...row }))
}, { immediate: true })

const editable = computed(() => props.owns && highlightMeaningsRead.value)

async function read(): Promise<void> {
  if (!props.owns || highlightMeaningsRead.value) return
  unread.value = false
  try {
    unread.value = !await readHighlightMeanings()
  } catch {
    unread.value = true
  }
}

// Retry leaves with the failure, so focus goes to the first color.
async function retryRead(): Promise<void> {
  await read()
  await nextTick()
  root.value?.querySelector<HTMLElement>('[data-highlights-retry], li button')?.focus()
}

watch([() => props.owns, settingsOpenCount], () => void read(), { immediate: true })

const unnamed = computed(() => rows.value.some((row) => needsName(row)))
const freeColor = computed(() => colors.find((color) => rows.value.every((row) => row.color !== color)))

function needsName(row: HighlightMeaning): boolean {
  return !row.name.trim() && !standardName(row.id)
}

function nameOf(row: HighlightMeaning): string {
  return row.name.trim() || standardName(row.id) || t('highlights.settings.unnamed')
}

function taken(row: HighlightMeaning, color: HighlightColor): boolean {
  return rows.value.some((other) => other !== row && other.color === color)
}

function colorLabel(row: HighlightMeaning, color: HighlightColor): string {
  const name = t(HIGHLIGHT_COLORS[color])
  return taken(row, color) ? t('highlights.settings.colorInUse', { color: name }) : name
}

/** A standard name is not stored: each reader sees it in their own language. */
function toStore(row: HighlightMeaning): HighlightMeaning {
  const name = row.name.trim()
  return { ...row, name: name === standardName(row.id) ? '' : name }
}

async function save(): Promise<void> {
  window.clearTimeout(timer)
  if (running || unnamed.value) return
  running = true
  try {
    while (written !== revision && !unnamed.value) {
      const at = revision
      state.value = 'saving'
      await saveHighlightMeanings(rows.value.map(toStore))
      written = at
    }
    state.value = written === revision ? 'saved' : 'idle'
  } catch {
    state.value = 'failed'
  } finally {
    running = false
  }
}

function changed(delay = 0): void {
  revision += 1
  window.clearTimeout(timer)
  timer = window.setTimeout(() => void save(), delay)
}

function add(): void {
  const color = freeColor.value
  if (!color) return
  const icon = icons.find((name) => rows.value.every((row) => row.icon !== name)) ?? 'star'
  const row = { id: crypto.randomUUID(), name: '', icon, color }
  rows.value.push(row)
  removed.value = null
  changed()
  void nextTick(() => document.getElementById(`${id}-name-${row.id}`)?.focus())
}

function remove(row: HighlightMeaning): void {
  const at = rows.value.indexOf(row)
  rows.value.splice(at, 1)
  removed.value = needsName(row) ? null : { row, at }
  changed()
  void nextTick(() => root.value?.querySelector<HTMLElement>('[data-highlights-focus]')?.focus())
}

function bringBack(): void {
  if (!removed.value) return
  const { row, at } = removed.value
  // A color that was added since can use the color of the removed one.
  const color = taken(row, row.color) ? freeColor.value : row.color
  if (rows.value.length >= MAX_MEANINGS || !color) return
  rows.value.splice(at, 0, { ...row, color })
  removed.value = null
  changed()
  void nextTick(() => document.getElementById(`${id}-name-${row.id}`)?.focus())
}

onBeforeUnmount(() => {
  if (written !== revision) void save()
})
</script>

<template>
  <section ref="root" class="prks-settings-section" :aria-labelledby="`${id}-heading`">
    <PrksSectionHeader :id="`${id}-heading`">
      {{ t('highlights.settings.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('highlights.settings.hint') }}</p>
    <ul class="prks-highlight-list" role="list">
      <li v-for="row in rows" :key="row.id" class="prks-highlight-row">
        <div v-if="!editable" class="prks-highlight-row__line">
          <HighlightChip :color="row.color" :icon="row.icon" /><span>{{ nameOf(row) }}</span>
        </div>
        <template v-else>
          <div class="prks-highlight-row__line">
            <button
              type="button"
              class="prks-highlight-row__look"
              :aria-expanded="opened === row.id"
              :aria-controls="`${id}-look-${row.id}`"
              :aria-label="t('highlights.settings.look', { name: nameOf(row) })"
              :title="t('highlights.settings.look', { name: nameOf(row) })"
              @click="opened = opened === row.id ? '' : row.id"
            >
              <HighlightChip :color="row.color" :icon="row.icon" />
              <PrksIcon :name="opened === row.id ? 'chevron-up' : 'chevron-down'" size="sm" />
            </button>
            <input
              :id="`${id}-name-${row.id}`"
              v-model="row.name"
              type="text"
              class="prks-settings-text-input"
              autocomplete="off"
              :maxlength="MEANING_NAME_MAX"
              :aria-label="t('highlights.settings.name', { color: t(HIGHLIGHT_COLORS[row.color]) })"
              :aria-invalid="needsName(row) || undefined"
              :aria-describedby="needsName(row) ? `${id}-status` : undefined"
              :placeholder="standardName(row.id)"
              @input="changed(SAVE_DELAY_MS)"
              @change="changed()"
            >
            <PrksButton
              v-if="rows.length > 1"
              variant="quiet-danger"
              icon="trash"
              :compact-label="t('highlights.settings.remove', { name: nameOf(row) })"
              @click="remove(row)"
            />
          </div>
          <div v-show="opened === row.id" :id="`${id}-look-${row.id}`" class="prks-highlight-row__choices">
            <fieldset>
              <legend>{{ t('highlights.settings.color') }}</legend>
              <label v-for="color in colors" :key="color">
                <input
                  v-model="row.color"
                  type="radio"
                  class="prks-sr-only"
                  :name="`${id}-color-${row.id}`"
                  :value="color"
                  :disabled="taken(row, color)"
                  :aria-label="colorLabel(row, color)"
                  @change="changed()"
                >
                <HighlightChip :color="color" :title="colorLabel(row, color)" />
              </label>
            </fieldset>
            <fieldset>
              <legend>{{ t('highlights.settings.icon') }}</legend>
              <label v-for="icon in icons" :key="icon">
                <input
                  v-model="row.icon"
                  type="radio"
                  class="prks-sr-only"
                  :name="`${id}-icon-${row.id}`"
                  :value="icon"
                  :aria-label="t(HIGHLIGHT_ICONS[icon])"
                  @change="changed()"
                >
                <HighlightChip :color="row.color" :icon="icon" :title="t(HIGHLIGHT_ICONS[icon])" />
              </label>
            </fieldset>
          </div>
        </template>
      </li>
    </ul>
    <PrksButton v-if="editable && rows.length < MAX_MEANINGS" data-highlights-focus icon="plus" @click="add">
      {{ t('highlights.settings.add') }}
    </PrksButton>
    <div v-if="owns" :id="`${id}-status`" class="prks-preference-feedback" role="status">
      <template v-if="!editable">
        <template v-if="unread">
          <PrksInlineMessage tone="error">{{ t('highlights.settings.unread') }}</PrksInlineMessage>
          <PrksButton data-highlights-retry icon="rotate-ccw" @click="retryRead">{{ t('common.action.retry') }}</PrksButton>
        </template>
        <span v-else>{{ t('common.status.loading') }}</span>
      </template>
      <PrksInlineMessage v-else-if="unnamed" tone="error">{{ t('highlights.settings.needsName') }}</PrksInlineMessage>
      <template v-else-if="state === 'failed'">
        <PrksInlineMessage tone="error">{{ t('highlights.settings.failed') }}</PrksInlineMessage>
        <PrksButton icon="rotate-ccw" @click="save">{{ t('common.action.retry') }}</PrksButton>
      </template>
      <span v-else-if="state === 'saving'">{{ t('common.status.saving') }}</span>
      <template v-else-if="state === 'saved' && !removed">
        <PrksIcon name="check" size="nav" />{{ t('highlights.settings.saved') }}
      </template>
      <template v-if="removed">
        <span>{{ t('highlights.settings.removed', { name: nameOf(removed.row) }) }}</span>
        <PrksButton icon="undo-2" @click="bringBack">{{ t('pdfViewer.undo') }}</PrksButton>
      </template>
    </div>
    <p v-else class="prks-settings-hint">{{ t('settings.scope.ownerChanges') }}</p>
  </section>
</template>

<style scoped>
.prks-highlight-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  margin: var(--space-sm) 0;
  padding: 0;
  list-style: none;
}
.prks-highlight-row__line {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.prks-highlight-row__line input { flex: 1; min-width: 0; }
.prks-highlight-row__look {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  min-height: var(--control-height-md);
  padding: 2px 6px;
  color: var(--text-primary);
  background: transparent;
  border: 1px solid var(--border);
  cursor: pointer;
}
.prks-highlight-row__look:hover { background: var(--hover-overlay); }
.prks-highlight-row__look:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.prks-highlight-row__choices {
  padding: var(--space-sm) 0 var(--space-sm) var(--space-sm);
}
.prks-highlight-row__choices fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.prks-highlight-row__choices legend {
  padding: var(--space-sm) 0 var(--space-xs);
  font-size: var(--text-sm);
}
.prks-highlight-row__choices label {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--control-height-md);
  min-height: var(--control-height-md);
  margin: 0;
  cursor: pointer;
}
.prks-highlight-row__choices label:has(:checked) :deep(.prks-highlight-chip) {
  outline: 2px solid var(--text-primary);
  outline-offset: 2px;
}
.prks-highlight-row__choices label:has(:focus-visible) {
  outline: 2px solid var(--focus-ring);
}
.prks-highlight-row__choices label:has(:disabled) {
  cursor: not-allowed;
  opacity: 0.3;
}
@media (any-pointer: coarse) {
  .prks-highlight-row__look,
  .prks-highlight-row__choices label { min-width: 44px; min-height: 44px; }
}
</style>
