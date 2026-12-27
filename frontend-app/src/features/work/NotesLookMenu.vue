<script setup lang="ts">
import { computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { computed, ref, useId } from 'vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import { t } from '../../i18n'
import { NOTES_FONTS, NOTES_SIZES, NOTES_WIDTHS, notesLook, setNotesLook, type NotesLook } from './notes-look'

const id = useId()
const menu = ref<HTMLElement | null>(null)

const choice = <K extends keyof NotesLook>(key: K) => computed({
  get: () => notesLook.value[key],
  set: (value: NotesLook[K]) => setNotesLook({ [key]: value }),
})
const font = choice('font')
const textSize = choice('size')
const width = choice('width')

const fontLabel = (value: NotesLook['font']) => ({
  inter: t('work.notes.look.inter'), serif: t('work.notes.look.serif'), mono: t('work.notes.look.mono'),
})[value]
const sizeLabel = (value: NotesLook['size']) => ({
  small: t('work.notes.look.small'), normal: t('work.notes.look.normal'), large: t('work.notes.look.large'),
})[value]
const widthLabel = (value: NotesLook['width']) => ({
  full: t('work.notes.look.full'), text: t('work.notes.look.letters'),
})[value]

/** The toolbar button, or More tools when the button is in that closed menu. */
function anchor(): HTMLElement | undefined {
  const buttons = menu.value?.closest('.work-notes-pane')?.querySelectorAll<HTMLElement>('.prks-notes-look, .prks-notes-more')
  return Array.from(buttons ?? []).find((button) => button.getClientRects().length > 0)
}

async function toggled(event: ToggleEvent) {
  const at = anchor()
  const el = menu.value
  if (event.newState !== 'open' || !at || !el) return
  const position = await computePosition(at, el, {
    placement: 'bottom-end',
    strategy: 'fixed',
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 }), size({
      padding: 8,
      apply: ({ availableHeight }) => { el.style.maxHeight = `${availableHeight}px` },
    })],
  })
  el.style.left = `${position.x}px`
  el.style.top = `${position.y}px`
  el.querySelector<HTMLElement>('input:checked')?.focus({ preventScroll: true })
}
</script>

<template>
  <div
    ref="menu"
    class="notes-look"
    popover="auto"
    role="group"
    :aria-label="t('work.notes.look.title')"
    data-notes-look
    @toggle="toggled"
  >
    <PrksChoiceGroup
      :id="`${id}-font`" v-model="font" class="notes-look__font" :label="t('work.notes.look.font')"
      :choices="NOTES_FONTS" :label-for="fontLabel" :short-label-for="fontLabel" :disabled="false"
    />
    <PrksChoiceGroup
      :id="`${id}-size`" v-model="textSize" :label="t('work.notes.look.size')"
      :choices="NOTES_SIZES" :label-for="sizeLabel" :short-label-for="sizeLabel" :disabled="false"
    />
    <PrksChoiceGroup
      :id="`${id}-width`" v-model="width" :label="t('work.notes.look.width')"
      :choices="NOTES_WIDTHS" :label-for="widthLabel" :short-label-for="widthLabel" :disabled="false"
    />
    <p class="meta-row">{{ t('work.notes.look.scope') }}</p>
  </div>
</template>

<style scoped>
.notes-look {
  box-sizing: border-box;
  position: fixed;
  inset: auto;
  width: min(20rem, calc(100vw - 16px));
  margin: 0;
  padding: var(--space-md);
  overflow-y: auto;
  background: var(--surface);
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.notes-look > * + * { margin-top: var(--space-md); }
.notes-look :deep(.prks-segmented) { grid-auto-columns: minmax(0, 1fr); width: 100%; }
.notes-look__font :deep(label:nth-child(2)) { font-family: var(--font-family-serif); }
.notes-look__font :deep(label:nth-child(3)) { font-family: var(--font-family-mono); }
</style>
