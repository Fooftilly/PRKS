<script setup lang="ts">
/** The pages of a source of pictures, in their order. Editors drag them, and add more at the end. */
import { nextTick, ref, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'

const props = defineProps<{
  pages: readonly { readonly id: string; readonly name: string; readonly src: string | null }[]
  current: string
  editable: boolean
  busy?: boolean
}>()
const emit = defineEmits<{
  open: [id: string]
  move: [from: number, to: number]
  add: [files: File[]]
}>()

const list = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const dragged = ref(-1)
/** Where the dragged page would stand: the gap before the page with this number. */
const gap = ref(-1)

const buttons = () => [...list.value?.querySelectorAll<HTMLElement>('[data-page]') ?? []]

function onKeydown(event: KeyboardEvent, at: number): void {
  const forward = getComputedStyle(event.currentTarget as Element).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
  const last = props.pages.length - 1
  const to = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? at + (event.key === forward ? 1 : -1) : -1
  if (to < 0 || to > last) return
  event.preventDefault()
  emit('open', props.pages[to]!.id)
  buttons()[to]?.focus()
}

// Another pane or member changed the pages: the numbers of the drag are not true any more.
watch(() => props.pages.map((page) => page.id).join(), end)

watch(() => props.current, async (id) => {
  await nextTick()
  const at = props.pages.findIndex((page) => page.id === id)
  buttons()[at]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
})

function onDragStart(event: DragEvent, at: number): void {
  if (!props.editable || props.busy) return event.preventDefault()
  dragged.value = at
  event.dataTransfer!.effectAllowed = 'move'
  // Firefox drags only what has data.
  event.dataTransfer!.setData('text/plain', '')
}

function onDragOver(event: DragEvent, at: number): void {
  if (dragged.value < 0) return
  event.preventDefault()
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const before = event.clientX < box.left + box.width / 2
  const rtl = getComputedStyle(event.currentTarget as Element).direction === 'rtl'
  gap.value = before === rtl ? at + 1 : at
}

function onDrop(event: DragEvent): void {
  if (dragged.value < 0) return
  event.preventDefault()
  const from = dragged.value
  const to = gap.value > from ? gap.value - 1 : gap.value
  end()
  if (to >= 0 && to !== from) emit('move', from, to)
}

function end(): void {
  dragged.value = gap.value = -1
}

function onPicked(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = [...input.files ?? []]
  input.value = ''
  if (files.length) emit('add', files)
}
</script>

<template>
  <div class="page-strip" data-page-strip>
    <ol ref="list" class="page-strip__pages" :aria-label="t('pictures.pages')">
      <li
        v-for="(page, at) in pages" :key="page.id" class="page-strip__item"
        :class="{ 'page-strip__item--before': gap === at, 'page-strip__item--after': gap === pages.length && at === pages.length - 1 }"
        :draggable="editable && !busy && pages.length > 1 ? 'true' : undefined"
        @dragstart="onDragStart($event, at)" @dragover="onDragOver($event, at)" @drop="onDrop" @dragend="end"
      >
        <button
          type="button" class="page-strip__page" :data-page="page.id" :aria-current="page.id === current ? 'page' : undefined"
          :aria-label="t('pictures.pageNamed', { page: at + 1, name: page.name })" :title="page.name"
          :tabindex="page.id === current ? 0 : -1"
          @click="emit('open', page.id)" @keydown="onKeydown($event, at)"
        >
          <img v-if="page.src" class="page-strip__picture" :src="page.src" alt="" loading="lazy" draggable="false">
          <span v-else class="page-strip__picture page-strip__picture--none" aria-hidden="true"><PrksIcon name="image" size="nav" /></span>
          <span class="page-strip__number">{{ at + 1 }}</span>
        </button>
      </li>
    </ol>
    <button v-if="editable" type="button" class="page-strip__add" data-prks-edit data-add-pages :disabled="busy" :aria-label="t('pictures.add')" :title="t('pictures.add')" @click="picker?.click()">
      <PrksIcon name="plus" size="nav" />
    </button>
    <input v-if="editable" ref="picker" type="file" multiple accept="image/*,.heic,.heif,.tif,.tiff,.avif" class="file-input-hidden" tabindex="-1" aria-hidden="true" data-prks-edit @change="onPicked">
  </div>
</template>

<style scoped>
.page-strip { display: flex; align-items: flex-start; gap: var(--space-sm); min-width: 0; padding: var(--space-sm); overflow-x: auto; }
.page-strip__pages { display: flex; gap: var(--space-sm); margin: 0; padding: 0; list-style: none; }
.page-strip__item { position: relative; flex: none; }
.page-strip__item--before::before, .page-strip__item--after::after {
  position: absolute;
  inset-block: 0;
  inset-inline-start: calc(var(--space-sm) / -2 - 1px);
  width: 2px;
  background: var(--accent);
  content: '';
}
.page-strip__item--after::after { inset-inline: auto calc(var(--space-sm) / -2 - 1px); }
.page-strip__page {
  display: grid;
  justify-items: center;
  gap: var(--space-xs);
  padding: var(--space-xs);
  border: 1px solid transparent;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}
.page-strip__page:hover { background: var(--hover-overlay); }
.page-strip__page[aria-current] { border-color: var(--border-strong); background: var(--surface-selected); color: var(--text-primary); }
.page-strip__picture { display: grid; place-items: center; width: 56px; height: 72px; object-fit: contain; }
.page-strip__picture--none { border: 1px solid var(--border); }
.page-strip__add {
  display: grid;
  flex: none;
  place-items: center;
  width: 66px;
  height: 82px;
  border: 1px dashed var(--border-strong);
  background: none;
  color: var(--text-secondary);
  cursor: pointer;
}
.page-strip__add:hover:not(:disabled) { background: var(--hover-overlay); color: var(--text-primary); }
.page-strip__add:disabled { cursor: default; opacity: 0.6; }
</style>
