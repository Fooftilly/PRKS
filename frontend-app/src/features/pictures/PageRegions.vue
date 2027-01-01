<script setup lang="ts">
/** The marked parts of one page as a list, with one form for a comment and a color. */
import { computed, nextTick, ref, watch } from 'vue'
import type { PicturePage, PictureRegion } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksTileChoice from '../../components/PrksTileChoice.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { HIGHLIGHT_COLORS, type HighlightColor } from '../work/highlight-meanings'
import { REGION_INKS } from './region-colors'
import type { Regions } from './regions'

const props = defineProps<{
  page: PicturePage
  regions: Regions
  editable: boolean
  locked: boolean
}>()
const emit = defineEmits<{
  /** Move the picture to the region. */
  show: [region: PictureRegion]
  insert: [region: PictureRegion]
  again: [region: PictureRegion]
}>()

const { busy, problem, selected, unsaved, orphans, edit } = props.regions
const root = ref<HTMLElement | null>(null)
const headingId = newDomId()
const problemId = newDomId()
const colors = (Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((color) => ({ value: color, swatch: color, label: () => t(HIGHLIGHT_COLORS[color]) }))
const waits = computed(() => (unsaved.value?.assetId === props.page.asset_id ? unsaved.value : null))

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}
const focusComment = () => focus('[data-region-comment]')
const focusRegion = (id: string) => focus(`[data-region="${id}"]`)

async function changeTo(region: PictureRegion): Promise<void> {
  await props.regions.change(region)
  void focusComment()
}
async function submit(): Promise<void> {
  const { id } = edit
  if (await props.regions.submit()) void focusRegion(id)
}
async function retry(): Promise<void> {
  const id = unsaved.value!.id
  if (await props.regions.sendAgain()) void (edit.id === id ? focusComment() : focusRegion(id))
}
async function cancel(): Promise<void> {
  const { id } = edit
  void ((await props.regions.cancel()) ? focusRegion(id) : focusComment())
}
async function remove(region: PictureRegion): Promise<void> {
  const { asset_id: assetId } = props.page
  const at = props.page.regions.findIndex(({ id }) => id === region.id)
  if (!(await props.regions.remove(region)) || props.page.asset_id !== assetId) return
  const next = props.page.regions[Math.min(at, props.page.regions.length - 1)]
  void (next ? focusRegion(next.id) : focus('[data-regions-heading]'))
}

watch(selected, async (id) => {
  await nextTick()
  root.value?.querySelector(`[data-region-row="${id}"]`)?.scrollIntoView?.({ block: 'nearest' })
})

const focusRetry = () => focus('[data-region-retry]')
defineExpose({ focusComment, focusRetry })
</script>

<template>
  <section ref="root" class="page-regions" :aria-labelledby="headingId">
    <h2 :id="headingId" class="page-regions__heading" tabindex="-1" data-regions-heading>{{ t('pictures.region.title') }}</h2>
    <div v-for="one in orphans" :key="one.id" class="page-regions__problem" role="alert" data-region-orphan>
      <p class="prks-status prks-status--danger">{{ t('pictures.region.commentLost') }}</p>
      <blockquote class="page-regions__orphan" dir="auto">{{ one.comment || t('pictures.region.noComment') }}</blockquote>
      <PrksButton size="sm" variant="ghost" @click="regions.forgetOrphan(one.id)">{{ t('pictures.region.forget') }}</PrksButton>
    </div>
    <p v-if="!page.regions.length" class="meta-row page-regions__none">{{ t('pictures.region.none') }}</p>
    <ol v-else class="page-regions__list">
      <li
        v-for="region in page.regions" :key="region.id" class="page-regions__row" :data-region-row="region.id"
        :class="{ 'page-regions__row--selected': region.id === selected }" :style="{ borderInlineStartColor: region.color }"
      >
        <form v-if="editable && edit.id === region.id" class="page-regions__form" @submit.prevent="submit" @keydown.esc.stop.prevent="cancel">
          <label class="page-regions__field">
            <span>{{ t('pictures.region.commentOf', { number: region.number }) }}</span>
            <textarea v-model="edit.comment" class="prks-textarea" :readonly="busy" data-region-comment rows="3" maxlength="5000" dir="auto" :aria-describedby="problem ? problemId : undefined"></textarea>
          </label>
          <PrksTileChoice v-model="edit.color" :label="t('pictures.region.color')" :options="colors" :disabled="busy" />
          <div class="page-regions__actions">
            <PrksButton size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" :disabled="busy || locked" data-region-again @click="emit('again', region)">{{ t('pictures.region.again') }}</PrksButton>
          </div>
        </form>
        <template v-else>
          <button
            type="button" class="page-regions__show" :data-region="region.id" :aria-current="region.id === selected ? 'true' : undefined"
            :aria-label="region.comment ? t('pictures.region.named', { number: region.number, comment: region.comment }) : t('pictures.region.number', { number: region.number })"
            @click="emit('show', region)"
          >
            <span class="page-regions__number" :style="{ background: REGION_INKS[region.color] }">{{ region.number }}</span>
            <span class="page-regions__comment" :class="{ 'page-regions__comment--none': !region.comment }" dir="auto">{{ region.comment || t('pictures.region.noComment') }}</span>
          </button>
          <span v-if="editable" class="page-regions__tools" data-prks-edit>
            <PrksIconButton variant="ghost" :label="t('pictures.region.insert', { number: region.number })" :title="t('pictures.region.insertTitle')" data-region-insert @click="emit('insert', region)"><PrksIcon name="link" size="sm" /></PrksIconButton>
            <PrksIconButton variant="ghost" :disabled="busy" :label="t('pictures.region.edit', { number: region.number })" :title="t('common.action.edit')" data-region-edit @click="changeTo(region)"><PrksIcon name="pencil" size="sm" /></PrksIconButton>
            <PrksIconButton variant="ghost" :disabled="busy || locked" :label="t('pictures.region.deleteOf', { number: region.number })" :title="t('common.action.delete')" data-region-delete @click="remove(region)"><PrksIcon name="trash-2" size="sm" /></PrksIconButton>
          </span>
        </template>
      </li>
    </ol>
    <p v-if="problem || (waits && !busy)" :id="problemId" class="prks-status prks-status--danger page-regions__problem" role="alert">
      {{ problem ? problem() : t('pictures.region.notSaved') }}
      <template v-if="waits && !busy">
        <PrksButton size="sm" data-region-retry @click="retry">{{ t('common.action.retry') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" @click="regions.forget()">{{ t('pictures.region.forget') }}</PrksButton>
      </template>
    </p>
  </section>
</template>

<style scoped>
.page-regions__heading { margin: 0 0 var(--space-xs); font-size: var(--text-md); font-weight: var(--weight-semibold); }
.page-regions__none { margin: 0; }
.page-regions__list { margin: 0; padding: 0; font-size: var(--text-md); list-style: none; }
.page-regions__row { display: flex; flex-wrap: wrap; align-items: flex-start; border-block-end: 1px solid var(--border); border-inline-start: 4px solid transparent; }
.page-regions__row--selected { background: var(--surface-selected); }
.page-regions__show {
  display: flex;
  flex: 1 1 10rem;
  align-items: flex-start;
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
.page-regions__show:hover { background: var(--hover-overlay); }
.page-regions__number {
  display: grid;
  flex: none;
  place-items: center;
  box-sizing: border-box;
  min-width: 22px;
  height: 22px;
  padding-inline: 5px;
  border-radius: var(--radius-round);
  color: var(--text-inverse);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}
.page-regions__comment { min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
.page-regions__comment--none { color: var(--text-secondary); }
.page-regions__tools { display: inline-flex; flex: none; margin-inline-start: auto; }
.page-regions__form { display: grid; flex: 1 1 100%; gap: var(--space-sm); min-width: 0; padding: var(--space-sm); }
.page-regions__field { display: grid; gap: var(--space-xs); font-size: var(--text-sm); }
.page-regions__field textarea { width: 100%; box-sizing: border-box; resize: vertical; }
.page-regions__actions, .page-regions__problem { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); }
.page-regions__problem { margin: var(--space-sm) 0 0; }
.page-regions__problem > p { flex: 1 1 100%; margin: 0; }
.page-regions__orphan { flex: 1 1 100%; margin: 0; padding: var(--space-xs) var(--space-sm); border-inline-start: 2px solid var(--border-strong); color: var(--text-secondary); overflow-wrap: anywhere; white-space: pre-wrap; }
@media (any-pointer: coarse) {
  .page-regions__show { min-height: 44px; }
}
</style>
