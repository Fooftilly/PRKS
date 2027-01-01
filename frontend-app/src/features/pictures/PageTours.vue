<script setup lang="ts">
/** The tours of a source of pictures as a list, with the steps of the open one. */
import { computed, nextTick, ref, watch } from 'vue'
import type { PicturePage, PictureTour } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import TourForm from './TourForm.vue'
import type { Tours, TourView } from './tours'

const props = defineProps<{
  tours: Tours
  pages: readonly PicturePage[]
  editable: boolean
  locked: boolean
  /** What the picture shows now. Null while it opens. */
  view: () => TourView | null
}>()
const emit = defineEmits<{
  start: [tour: PictureTour]
  /** Show one step without the others. */
  show: [tour: PictureTour, at: number]
  insert: [tour: PictureTour]
}>()

const { busy, problem, opened, edit, lost, formAt, now } = props.tours
const list = computed(() => props.tours.tours.tours)
const root = ref<HTMLElement | null>(null)
const headingId = newDomId()
const numbers = computed(() => new Map(props.pages.map((page, at) => [page.asset_id, at + 1])))
const pageName = (id: string) => (numbers.value.has(id) ? t('pictures.tour.page', { page: numbers.value.get(id)! }) : t('pictures.tour.noPage'))
const isNew = computed(() => edit.kind === 'tour' && !lost.value && !props.tours.find(edit.tour))
const inForm = (tour: PictureTour, at: number) => edit.kind === 'step' && edit.tour === tour.id && formAt.value === at

const formHidden = computed(() => edit.kind === 'step' && !lost.value && opened.value !== edit.tour)
function toggle({ id }: PictureTour): void {
  opened.value = opened.value === id ? '' : id
  problem.value = null
}

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}
const focusForm = () => focus('[data-tour-title]')
const focusTour = (id: string) => focus(`[data-tour="${id}"]`)

async function changeTour(tour: PictureTour | null): Promise<void> {
  if (await props.tours.changeTour(tour)) void focusForm()
}
async function changeStep(tour: PictureTour, at: number): Promise<void> {
  if (await props.tours.changeStep(tour, at)) void focusForm()
}
async function addStep(tour: PictureTour): Promise<void> {
  const view = props.view()
  if (view && await props.tours.addStep(tour, view)) void focusForm()
}
async function submit(): Promise<void> {
  const { kind, tour } = edit
  if (await props.tours.submit()) void (kind === 'step' ? focus(`[data-tour-row="${tour}"] [data-tour-add]`) : focusTour(tour))
}
async function cancel(): Promise<void> {
  const { tour } = edit
  if (await props.tours.cancel()) void (props.tours.find(tour) ? focusTour(tour) : focus('[data-tour-new]'))
}
async function move(tour: PictureTour, from: number, to: number): Promise<void> {
  const side = to < from ? 'earlier' : 'later'
  if (!(await props.tours.move(tour, from, to))) return
  const end = to === 0 || to === tour.steps.length - 1
  void focus(`[data-step-at="${to}"] ${end ? '[data-step]' : `[data-step-${side}]`}`)
}
async function removeStep(tour: PictureTour, at: number): Promise<void> {
  if (!(await props.tours.removeStep(tour, at))) return
  const left = props.tours.find(tour.id)?.steps.length
  void focus(left ? `[data-step-at="${Math.min(at, left - 1)}"] [data-step]` : '[data-tour-add]')
}
async function remove(tour: PictureTour): Promise<void> {
  if (await props.tours.remove(tour)) void focus('[data-tours-heading]')
}

watch(now, async (step, before) => {
  if (!step || (step.at === before?.at && step.tour.id === before.tour.id)) return
  opened.value = step.tour.id
  await nextTick()
  root.value?.querySelector('[data-step][aria-current]')?.scrollIntoView?.({ block: 'nearest' })
})
const focusStart = (id: string) => focus(`[data-tour-row="${id}"] [data-tour-start]`)
defineExpose({ focusStart })
</script>

<template>
  <section ref="root" class="page-tours" :aria-labelledby="headingId" data-tours>
    <h2 :id="headingId" class="page-tours__heading" tabindex="-1" data-tours-heading>{{ t('pictures.tour.title') }}</h2>
    <p v-if="!list.length && !isNew" class="meta-row page-tours__none">{{ editable ? t('pictures.tour.none') : t('pictures.tour.noneYet') }}</p>
    <ul v-if="list.length" class="page-tours__list">
      <li v-for="tour in list" :key="tour.id" class="page-tours__tour" :data-tour-row="tour.id">
        <TourForm v-if="editable && edit.kind === 'tour' && edit.tour === tour.id" :tours="tours" @submit="submit" @cancel="cancel" />
        <div v-else class="page-tours__line">
          <button type="button" class="page-tours__open" :aria-expanded="opened === tour.id" :data-tour="tour.id" @click="toggle(tour)">
            <PrksIcon :name="opened === tour.id ? 'chevron-down' : 'chevron-right'" size="sm" />
            <span class="page-tours__words"><strong dir="auto">{{ tour.title }}</strong><span class="page-tours__quiet">{{ t('pictures.tour.steps', { count: tour.steps.length }) }}</span></span>
          </button>
          <span v-if="editable && opened === tour.id" class="page-tours__tools" data-prks-edit>
            <PrksIconButton variant="ghost" :label="t('pictures.tour.insert', { title: tour.title })" :title="t('pictures.region.insertTitle')" data-tour-insert @click="emit('insert', tour)"><PrksIcon name="link" size="sm" /></PrksIconButton>
            <PrksIconButton variant="ghost" :disabled="busy" :label="t('pictures.tour.rename', { title: tour.title })" :title="t('pictures.tour.renameTitle')" data-tour-edit @click="changeTour(tour)"><PrksIcon name="pencil" size="sm" /></PrksIconButton>
            <PrksIconButton variant="ghost" :disabled="busy || locked" :label="t('pictures.tour.deleteOf', { title: tour.title })" :title="t('common.action.delete')" data-tour-delete @click="remove(tour)"><PrksIcon name="trash-2" size="sm" /></PrksIconButton>
          </span>
        </div>
        <div v-if="opened === tour.id" class="page-tours__body">
          <PrksButton v-if="tour.steps.length" size="sm" variant="primary" icon="play" data-tour-start @click="emit('start', tour)">{{ t('pictures.tour.start') }}</PrksButton>
          <p v-else class="page-tours__quiet page-tours__none">{{ t('pictures.tour.noSteps') }}</p>
          <ol v-if="tour.steps.length" class="page-tours__steps">
            <li v-for="(step, at) in tour.steps" :key="at" class="page-tours__step" :data-step-at="at">
              <TourForm v-if="editable && inForm(tour, at)" :tours="tours" :page="numbers.get(edit.view!.asset_id) ?? 0" :view="view" @submit="submit" @cancel="cancel" />
              <template v-else>
                <button type="button" class="page-tours__show" data-step :aria-current="now?.tour.id === tour.id && now.at === at ? 'step' : undefined" @click="emit('show', tour, at)">
                  <span class="page-tours__number">{{ at + 1 }}</span>
                  <span class="page-tours__words">
                    <strong v-if="step.title" dir="auto">{{ step.title }}</strong>
                    <span v-if="step.note" class="page-tours__note" dir="auto">{{ step.note }}</span>
                    <span class="page-tours__quiet">{{ pageName(step.asset_id) }}</span>
                  </span>
                </button>
                <span v-if="editable" class="page-tours__tools" data-prks-edit>
                  <PrksIconButton variant="ghost" :disabled="busy || locked || at === 0" :label="t('pictures.tour.earlier', { number: at + 1 })" :title="t('pictures.tour.earlierTitle')" data-step-earlier @click="move(tour, at, at - 1)"><PrksIcon name="arrow-up" size="sm" /></PrksIconButton>
                  <PrksIconButton variant="ghost" :disabled="busy || locked || at === tour.steps.length - 1" :label="t('pictures.tour.later', { number: at + 1 })" :title="t('pictures.tour.laterTitle')" data-step-later @click="move(tour, at, at + 1)"><PrksIcon name="arrow-down" size="sm" /></PrksIconButton>
                  <PrksIconButton variant="ghost" :disabled="busy" :label="t('pictures.tour.editStep', { number: at + 1 })" :title="t('common.action.edit')" data-step-edit @click="changeStep(tour, at)"><PrksIcon name="pencil" size="sm" /></PrksIconButton>
                  <PrksIconButton variant="ghost" :disabled="busy || locked" :label="t('pictures.tour.deleteStepOf', { number: at + 1 })" :title="t('common.action.delete')" data-step-delete @click="removeStep(tour, at)"><PrksIcon name="trash-2" size="sm" /></PrksIconButton>
                </span>
              </template>
            </li>
          </ol>
          <TourForm v-if="editable && edit.kind === 'step' && edit.tour === tour.id && formAt < 0" :tours="tours" :page="numbers.get(edit.view!.asset_id) ?? 0" :view="view" @submit="submit" @cancel="cancel" />
          <PrksButton v-else-if="editable" size="sm" icon="plus" :disabled="busy || locked" data-tour-add data-prks-edit @click="addStep(tour)">{{ t('pictures.tour.add') }}</PrksButton>
        </div>
      </li>
    </ul>
    <TourForm v-if="editable && (isNew || lost)" :tours="tours" @submit="submit" @cancel="cancel" />
    <PrksButton v-else-if="editable" size="sm" icon="plus" :disabled="busy || locked" data-tour-new data-prks-edit @click="changeTour(null)">{{ t('pictures.tour.new') }}</PrksButton>
    <p v-if="problem && (!edit.kind || formHidden)" class="prks-status prks-status--danger page-tours__none" role="alert">{{ problem() }}</p>
  </section>
</template>

<style scoped>
.page-tours { font-size: var(--text-md); }
.page-tours__heading { margin: 0 0 var(--space-xs); font-size: var(--text-md); font-weight: var(--weight-semibold); }
.page-tours__none { margin: 0 0 var(--space-sm); }
.page-tours__list, .page-tours__steps { margin: 0; padding: 0; list-style: none; }
.page-tours__list { margin-block-end: var(--space-sm); }
.page-tours__tour { border-block-end: 1px solid var(--border); }
.page-tours__line, .page-tours__step { display: flex; flex-wrap: wrap; align-items: flex-start; }
.page-tours__step { border-block-end: 1px solid var(--border); }
.page-tours__open, .page-tours__show {
  display: flex;
  flex: 1 1 9rem;
  gap: var(--space-sm);
  min-width: 0;
  min-height: 40px;
  padding: var(--space-sm);
  border: 0;
  background: none;
  color: var(--text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.page-tours__open > :first-child { flex: none; margin-block-start: 3px; }
.page-tours__open:hover, .page-tours__show:hover { background: var(--hover-overlay); }
.page-tours__open:focus-visible, .page-tours__show:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.page-tours__show[aria-current] { background: var(--surface-selected); }
.page-tours__number {
  display: grid;
  flex: none;
  place-items: center;
  box-sizing: border-box;
  min-width: 22px;
  height: 22px;
  padding-inline: 5px;
  border: 1px solid var(--border-strong);
  border-radius: 11px;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}
.page-tours__words { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.page-tours__words > strong { font-weight: var(--weight-semibold); }
.page-tours__note { display: -webkit-box; overflow: hidden; white-space: pre-line; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
.page-tours__quiet { color: var(--text-secondary); font-size: var(--text-sm); }
.page-tours__tools { display: inline-flex; flex: none; margin-inline-start: auto; }
.page-tours__body { display: grid; justify-items: start; gap: var(--space-sm); padding: 0 0 var(--space-md) var(--space-md); }
.page-tours__steps { justify-self: stretch; border-block-start: 1px solid var(--border); }
@media (any-pointer: coarse) {
  .page-tours__open, .page-tours__show { min-height: 44px; }
}
</style>
