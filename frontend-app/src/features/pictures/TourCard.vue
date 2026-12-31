<script setup lang="ts">
/** The step of a running tour, under the picture. */
import { nextTick, onMounted, ref, watch } from 'vue'
import type { PictureTour } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'

const props = defineProps<{
  tour: PictureTour
  at: number
  /** The page of the step was deleted. */
  gone: boolean
}>()
const emit = defineEmits<{ step: [by: number]; end: [] }>()
const card = ref<HTMLElement | null>(null)
const text = ref<HTMLElement | null>(null)

onMounted(() => card.value?.focus({ preventScroll: true }))
watch(() => props.at, async () => {
  if (text.value) text.value.scrollTop = 0
  await nextTick()
  // "Previous" of the first step is disabled, and a disabled button gives the focus away.
  if (!document.activeElement || document.activeElement === document.body) card.value?.focus({ preventScroll: true })
})
</script>

<template>
  <div ref="card" class="tour-card" tabindex="-1" role="group" :aria-label="t('pictures.tour.runs', { title: tour.title })" data-tour-card>
    <div class="tour-card__bar">
      <span class="tour-card__title" dir="auto">{{ tour.title }}</span>
      <span class="tour-card__step" data-tour-now>{{ t('pictures.tour.stepOf', { step: at + 1, count: tour.steps.length }) }}</span>
      <PrksIconButton :label="t('pictures.tour.previous')" :title="t('pictures.tour.previous')" :disabled="at === 0" data-tour-previous @click="emit('step', -1)"><PrksIcon name="chevron-left" size="nav" /></PrksIconButton>
      <PrksButton size="sm" variant="primary" data-tour-next @click="at === tour.steps.length - 1 ? emit('end') : emit('step', 1)">{{ at === tour.steps.length - 1 ? t('pictures.tour.finish') : t('pictures.tour.next') }}</PrksButton>
      <PrksIconButton variant="ghost" :label="t('pictures.tour.end')" :title="t('pictures.tour.end')" data-tour-end @click="emit('end')"><PrksIcon name="x" size="nav" /></PrksIconButton>
    </div>
    <div ref="text" class="tour-card__text" role="status">
      <strong v-if="tour.steps[at]!.title" dir="auto">{{ tour.steps[at]!.title }}</strong>
      <p v-if="tour.steps[at]!.note" dir="auto">{{ tour.steps[at]!.note }}</p>
      <p v-if="gone" class="tour-card__gone" data-tour-gone>{{ t('pictures.tour.pageGone') }}</p>
    </div>
  </div>
</template>

<style scoped>
/* One height for all steps, so that the picture stays where it is. */
.tour-card { display: flex; flex: 0 0 auto; flex-direction: column; box-sizing: border-box; block-size: clamp(7.5rem, 28%, 13rem); padding: var(--space-xs) var(--space-md) 0; border-block-start: 1px solid var(--border); background: var(--surface); }
.tour-card:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.tour-card__bar { display: flex; flex: none; align-items: center; gap: var(--space-sm); }
.tour-card__title { flex: 1 1 0; min-width: 0; overflow: hidden; color: var(--text-secondary); font-size: var(--text-sm); text-overflow: ellipsis; white-space: nowrap; }
.tour-card__step { flex: none; color: var(--text-secondary); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.tour-card__text { flex: 1 1 0; min-height: 0; padding-block: var(--space-xs) var(--space-sm); overflow-y: auto; font-size: var(--text-md); overflow-wrap: anywhere; }
.tour-card__text > strong { font-weight: var(--weight-semibold); }
.tour-card__text > p { max-width: 70ch; margin: 2px 0 0; white-space: pre-line; }
.tour-card__gone { color: var(--text-secondary); }
</style>
