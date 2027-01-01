<script setup lang="ts">
import { nextTick, ref } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { openPlaces, type OpenPlace } from '../places/open'
import { placeMarkup } from '../places/place'
import type { NoteEditor } from '../../note-editor/types'
import { placeNotesPopover } from './notes-popover'

const props = defineProps<{ currentEditor: () => NoteEditor | null }>()

const menu = ref<HTMLElement | null>(null)
const places = ref<OpenPlace[]>([])

/** One place goes in at once, and so does the one of the file `asked`. Several, or none, open the menu. */
async function open(asked?: string | null): Promise<void> {
  const tabId = window.prksContextFromElement?.(menu.value)?.tabId
  if (!tabId) return
  places.value = openPlaces(tabId)
  const place = asked && places.value.find((row) => row.workId === asked && row.place)
  if (place) return insert(place)
  if (places.value.length === 1 && places.value[0]!.place) return insert(places.value[0]!)
  await nextTick()
  menu.value?.showPopover()
}

function insert({ workId, title, place, label }: OpenPlace): void {
  const cm = props.currentEditor()?.codemirror
  if (!cm || !place) return
  const { line, ch } = cm.getCursor()
  const before = ch && cm.getRange({ line, ch: ch - 1 }, { line, ch })
  const space = before && !/[\s([{„“"'«‘]/u.test(before) ? ' ' : ''
  window.prksInsertNotesMarkup?.(cm, space + placeMarkup(workId, place, title ? `${title}, ${label}` : label))
}

function choose(place: OpenPlace): void {
  menu.value?.hidePopover()
  insert(place)
}

async function toggled(event: ToggleEvent): Promise<void> {
  if (!(await placeNotesPopover(event, menu.value, '.prks-notes-place'))) return
  const first = menu.value?.querySelector<HTMLElement>('button:not(:disabled)') ?? menu.value
  first?.focus({ preventScroll: true })
}

function move(event: KeyboardEvent): void {
  const rows = [...menu.value?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? []]
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (!step || !rows.length) return
  event.preventDefault()
  rows[(rows.indexOf(event.target as HTMLElement) + step + rows.length) % rows.length]!.focus()
}

defineExpose({ open })
</script>

<template>
  <div
    ref="menu"
    class="notes-place"
    popover="auto"
    role="group"
    tabindex="-1"
    :aria-label="t('places.menu')"
    data-notes-place
    @toggle="toggled"
    @keydown="move"
  >
    <p v-if="!places.length" class="meta-row notes-place__none">{{ t('places.none') }}</p>
    <button
      v-for="row in places"
      :key="row.workId + (row.title && 'beside')"
      type="button"
      class="notes-place__row"
      :disabled="!row.place"
      @click="choose(row)"
    >
      <PrksIcon :name="row.icon" size="sm" />
      <span class="notes-place__file" dir="auto">{{ row.title || t('places.thisFile') }}</span>
      <span class="notes-place__label">{{ row.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.notes-place {
  box-sizing: border-box;
  position: fixed;
  inset: auto;
  width: min(22rem, calc(100vw - 16px));
  margin: 0;
  padding: var(--space-xs) 0;
  overflow-y: auto;
  background: var(--surface);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.notes-place__none { margin: 0; padding: var(--space-sm) var(--space-md); }
.notes-place__row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  column-gap: var(--space-sm);
  width: 100%;
  min-height: 44px;
  padding: var(--space-xs) var(--space-md);
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: var(--text-sm);
  text-align: start;
  cursor: pointer;
}
.notes-place__row:hover:enabled { background: var(--hover-overlay); }
.notes-place__row:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.notes-place__row:disabled { cursor: default; }
.notes-place__file { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.notes-place__label { grid-column: 2; color: var(--text-secondary); }
</style>
