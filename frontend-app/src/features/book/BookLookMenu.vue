<script setup lang="ts">
/** How this device shows books: letters, line, page color and the way through the text. */
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import { computed, onBeforeUnmount, ref } from 'vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { bookLook, SIZES, WIDTHS, type BookPaper, type BookWidth } from './look'

defineProps<{ /** The text has lines to number. */ lines?: boolean }>()
const id = newDomId()
const size = computed(() => SIZES.indexOf(bookLook.size as (typeof SIZES)[number]))
function grow(by: 1 | -1): void {
  bookLook.size = SIZES[size.value + by] ?? bookLook.size
}
const width = computed<BookWidth>({
  get: () => (Object.keys(WIDTHS) as BookWidth[]).find((name) => WIDTHS[name] === bookLook.width) ?? 'medium',
  set: (name) => { bookLook.width = WIDTHS[name] },
})
const PAPERS = { white: 'pdfViewer.pageColorWhite', warm: 'pdfViewer.pageColorWarm', dark: 'pdfViewer.pageColorDark' } as const
const colors = window.prksReaderPageColor
const held = ref<BookPaper>(colors?.read() ?? 'white')
const stop = colors?.subscribe(() => { held.value = colors.read() })
onBeforeUnmount(() => stop?.())
const paper = computed<BookPaper>({ get: () => held.value, set: (color) => colors?.write(color) })
</script>

<template>
  <PopoverRoot>
    <PopoverTrigger as-child>
      <PrksIconButton :label="t('book.look')" :title="t('book.look')" data-book-look><PrksIcon name="a-large-small" size="nav" /></PrksIconButton>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent class="book-look" side="bottom" align="end" :side-offset="4" :collision-padding="8" :aria-label="t('book.look')">
        <div class="book-look__size" role="group" :aria-label="t('book.size')">
          <span class="prks-field__label" aria-hidden="true">{{ t('book.size') }}</span>
          <PrksIconButton :label="t('book.smaller')" :title="t('book.smaller')" :disabled="size <= 0" data-smaller @click="grow(-1)"><PrksIcon name="minus" size="nav" /></PrksIconButton>
          <span role="status" data-book-size>{{ bookLook.size }}</span>
          <PrksIconButton :label="t('book.larger')" :title="t('book.larger')" :disabled="size >= SIZES.length - 1" data-larger @click="grow(1)"><PrksIcon name="plus" size="nav" /></PrksIconButton>
        </div>
        <PrksChoiceGroup :id="`${id}-font`" v-model="bookLook.font" :label="t('book.font')" :choices="['serif', 'sans'] as const" :label-for="(font) => t(font === 'serif' ? 'book.serif' : 'book.sans')" :disabled="false" />
        <PrksChoiceGroup :id="`${id}-width`" v-model="width" :label="t('book.width')" :choices="['narrow', 'medium', 'wide'] as const" :label-for="(name) => t(name === 'narrow' ? 'book.narrow' : name === 'medium' ? 'book.medium' : 'book.wide')" :disabled="false" />
        <PrksChoiceGroup :id="`${id}-paper`" v-model="paper" :label="t('pdfViewer.pageColor')" :choices="['white', 'warm', 'dark'] as const" :label-for="(name) => t(PAPERS[name])" :disabled="false" />
        <PrksChoiceGroup :id="`${id}-flow`" v-model="bookLook.flow" :label="t('book.flow')" :choices="['scroll', 'pages'] as const" :label-for="(flow) => t(flow === 'pages' ? 'book.pages' : 'book.scroll')" :disabled="false" />
        <label v-if="lines" class="book-look__lines"><input v-model="bookLook.lines" type="checkbox" data-line-numbers>{{ t('book.lineNumbers') }}</label>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style>
.book-look { z-index: var(--z-dropdown); box-sizing: border-box; width: min(320px, calc(100vw - 16px)); padding: var(--space-md); border: 1px solid var(--border); background: var(--surface); color: var(--text-primary); box-shadow: var(--shadow-sm); }
.book-look .prks-field { margin: var(--space-sm) 0 0; }
.book-look .prks-choice-group:has(> :nth-child(3)) { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.book-look__size { display: flex; align-items: center; gap: var(--space-sm); }
.book-look__lines { display: flex; align-items: center; gap: var(--space-sm); min-height: 44px; margin-top: var(--space-sm); font-size: var(--text-md); }
.book-look__size .prks-field__label { flex: 1; margin: 0; }
.book-look__size [role='status'] { min-width: 2ch; font-variant-numeric: tabular-nums; text-align: center; }
</style>
