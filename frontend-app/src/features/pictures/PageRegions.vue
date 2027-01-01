<script setup lang="ts">
/** The places and the marked parts of one page as lists, with one form for a name, a comment and a color. */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { PicturePage, PictureRegion, PlaceLink } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksTileChoice from '../../components/PrksTileChoice.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { HIGHLIGHT_COLORS, type HighlightColor } from '../work/highlight-meanings'
import { placeLinkOf, recordOf } from './map-places'
import { pickPlaceTarget, pickSamePlace } from './place-pickers'
import { REGION_INKS } from './region-colors'
import type { Regions } from './regions'

const props = defineProps<{
  workId: string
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
const groupId = newDomId()
const problemId = newDomId()
const colors = (Object.keys(HIGHLIGHT_COLORS) as HighlightColor[]).map((color) => ({ value: color, swatch: color, label: () => t(HIGHLIGHT_COLORS[color]) }))
const groups = computed(() => {
  const places = props.page.regions.filter(({ name }) => name)
  const others = props.page.regions.filter(({ name }) => !name)
  return [
    ...(places.length ? [{ key: 'places', title: t('pictures.place.title'), rows: places }] : []),
    ...(others.length || !places.length ? [{ key: 'regions', title: t('pictures.region.title'), rows: others }] : []),
  ]
})
/** What a control of a row says to a screen reader. */
const SAID = {
  edit: ['pictures.place.edit', 'pictures.region.edit'],
  insert: ['pictures.place.insert', 'pictures.region.insert'],
  remove: ['pictures.place.deleteOf', 'pictures.region.deleteOf'],
} as const
function said(region: PictureRegion, what: keyof typeof SAID): string {
  const [place, other] = SAID[what]
  return region.name ? t(place, { name: region.name }) : t(other, { number: region.number })
}
function rowName({ name, number, comment }: PictureRegion): string {
  if (name) return comment ? t('pictures.place.named', { number, name, comment }) : t('pictures.place.numbered', { number, name })
  return comment ? t('pictures.region.named', { number, comment }) : t('pictures.region.number', { number })
}
const waits = computed(() => (unsaved.value?.assetId === props.page.asset_id ? unsaved.value : null))

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}
/** The name of a place, which it got from PRKS, is selected, so that the first letter replaces it. */
async function focusForm(): Promise<void> {
  await focus('[data-place-name], [data-region-comment]')
  root.value?.querySelector<HTMLInputElement>('[data-place-name]')?.select()
}
const focusRegion = (id: string) => focus(`[data-region="${id}"]`)

async function changeTo(region: PictureRegion): Promise<void> {
  await props.regions.change(region)
  void focusForm()
}
async function submit(): Promise<void> {
  const { id } = edit
  if (await props.regions.submit()) void focusRegion(id)
}
async function retry(): Promise<void> {
  const id = unsaved.value!.id
  if (await props.regions.sendAgain()) void (edit.id === id ? focusForm() : focusRegion(id))
}
async function cancel(): Promise<void> {
  const { id } = edit
  void ((await props.regions.cancel()) ? focusRegion(id) : focusForm())
}
async function remove(region: PictureRegion): Promise<void> {
  const { asset_id: assetId } = props.page
  const at = props.page.regions.findIndex(({ id }) => id === region.id)
  if (!(await props.regions.remove(region)) || props.page.asset_id !== assetId) return
  const next = props.page.regions[Math.min(at, props.page.regions.length - 1)]
  void (next ? focusRegion(next.id) : focus('[data-regions-heading]'))
}

// Links of a place

/** The list to choose from is on its way, or open. */
const picking = ref('')
let isOpen = true
onBeforeUnmount(() => { isOpen = false })
async function picked<T>(what: 'link' | 'same', pick: Promise<T>): Promise<T | null> {
  picking.value = what
  try {
    const taken = await pick
    return isOpen ? taken : null
  } finally {
    picking.value = ''
  }
}

async function addLink(region: PictureRegion): Promise<void> {
  const target = await picked('link', pickPlaceTarget(region, props.workId, () => isOpen))
  if (target) await props.regions.link(region, target)
  void focus(`[data-region-row="${region.id}"] [data-place-link]`)
}
async function removeLink(region: PictureRegion, link: PlaceLink): Promise<void> {
  if (await props.regions.unlink(region, link)) void focus(`[data-region-row="${region.id}"] [data-place-link]`)
}
async function joinPlace(region: PictureRegion): Promise<void> {
  const other = await picked('same', pickSamePlace(region, props.page.regions, () => isOpen))
  if (other) await props.regions.same(region, other)
  void focus(`[data-region-row="${region.id}"] [data-place-same]`)
}
async function partPlace(region: PictureRegion): Promise<void> {
  if (await props.regions.same(region, null)) void focus(`[data-region-row="${region.id}"] [data-place-same]`)
}

watch(selected, async (id) => {
  await nextTick()
  root.value?.querySelector(`[data-region-row="${id}"]`)?.scrollIntoView?.({ block: 'nearest' })
})

const focusRetry = () => focus('[data-region-retry]')
defineExpose({ focusForm, focusRetry })
</script>

<template>
  <div ref="root" class="page-regions">
    <div v-for="one in orphans" :key="one.id" class="page-regions__problem" role="alert" data-region-orphan>
      <p class="prks-status prks-status--danger">{{ t('pictures.region.commentLost') }}</p>
      <blockquote class="page-regions__orphan" dir="auto">{{ one.comment || t('pictures.region.noComment') }}</blockquote>
      <PrksButton size="sm" variant="ghost" @click="regions.forgetOrphan(one.id)">{{ t('pictures.region.forget') }}</PrksButton>
    </div>
    <section v-for="group in groups" :key="group.key" :aria-labelledby="`${groupId}-${group.key}`">
      <h2 :id="`${groupId}-${group.key}`" class="page-regions__heading" tabindex="-1" data-regions-heading>{{ group.title }}</h2>
      <p v-if="!group.rows.length" class="meta-row page-regions__none">{{ t('pictures.region.none') }}</p>
      <ol v-else class="page-regions__list">
        <li
          v-for="region in group.rows" :key="region.id" class="page-regions__row" :data-region-row="region.id"
          :class="{ 'page-regions__row--selected': region.id === selected }" :style="{ borderInlineStartColor: region.color }"
        >
          <form v-if="editable && edit.id === region.id" class="page-regions__form" @submit.prevent="submit" @keydown.esc.stop.prevent="cancel">
            <label v-if="region.name" class="page-regions__field">
              <span>{{ t('pictures.place.name') }}</span>
              <input v-model="edit.name" class="prks-input" :readonly="busy" data-place-name maxlength="200" required dir="auto" :aria-describedby="problem ? problemId : undefined">
            </label>
            <label class="page-regions__field">
              <span>{{ region.name ? t('pictures.place.note') : t('pictures.region.commentOf', { number: region.number }) }}</span>
              <textarea v-model="edit.comment" class="prks-textarea" :readonly="busy" data-region-comment rows="3" maxlength="5000" dir="auto" :aria-describedby="problem ? problemId : undefined"></textarea>
            </label>
            <PrksTileChoice v-model="edit.color" :label="t('pictures.region.color')" :options="colors" :disabled="busy" />
            <div class="page-regions__actions">
              <PrksButton size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
              <PrksButton size="sm" variant="ghost" :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
              <PrksButton size="sm" variant="ghost" :disabled="busy || locked" data-region-again @click="emit('again', region)">{{ region.name ? t('pictures.place.move') : t('pictures.region.again') }}</PrksButton>
            </div>
          </form>
          <template v-else>
            <button
              type="button" class="page-regions__show" :data-region="region.id" :aria-current="region.id === selected ? 'true' : undefined"
              :aria-label="rowName(region)" @click="emit('show', region)"
            >
              <span class="page-regions__number" :style="{ background: REGION_INKS[region.color] }">{{ region.number }}</span>
              <span class="page-regions__words">
                <strong v-if="region.name" dir="auto">{{ region.name }}</strong>
                <span v-if="region.comment || !region.name" :class="{ 'page-regions__comment--none': !region.comment || region.name }" dir="auto">{{ region.comment || t('pictures.region.noComment') }}</span>
              </span>
            </button>
            <span v-if="editable" class="page-regions__tools" data-prks-edit>
              <PrksIconButton variant="ghost" :label="said(region, 'insert')" :title="t('pictures.region.insertTitle')" data-region-insert @click="emit('insert', region)"><PrksIcon name="link" size="sm" /></PrksIconButton>
              <PrksIconButton variant="ghost" :disabled="busy" :label="said(region, 'edit')" :title="t('common.action.edit')" data-region-edit @click="changeTo(region)"><PrksIcon name="pencil" size="sm" /></PrksIconButton>
              <PrksIconButton variant="ghost" :disabled="busy || locked" :label="said(region, 'remove')" :title="t('common.action.delete')" data-region-delete @click="remove(region)"><PrksIcon name="trash-2" size="sm" /></PrksIconButton>
            </span>
            <ul v-if="region.links.length || region.same.length" class="page-regions__links" :aria-label="t('pictures.place.links', { name: region.name })">
              <li v-for="link in region.links" :key="`${link.kind}:${link.id}`">
                <a class="page-regions__link" :href="recordOf(link).href" :data-place-target="link.id"><PrksIcon :name="recordOf(link).icon" size="sm" /><span dir="auto">{{ link.title || link.id }}</span></a>
                <PrksIconButton
                  v-if="editable && region.id === selected" variant="ghost" :disabled="busy || locked" data-prks-edit data-place-unlink
                  :label="t('pictures.place.unlink', { record: link.title || link.id, name: region.name })" :title="t('pictures.place.unlinkTitle')" @click="removeLink(region, link)"
                ><PrksIcon name="x" size="sm" /></PrksIconButton>
              </li>
              <li v-for="other in region.same" :key="other.region_id">
                <a class="page-regions__link" v-bind="placeLinkOf(other)" data-place-other><PrksIcon name="map-pin" size="sm" /><span dir="auto">{{ t('pictures.place.alsoOn', { map: other.title, place: other.name }) }}</span></a>
              </li>
            </ul>
            <div v-if="editable && region.name && region.id === selected" class="page-regions__actions page-regions__more" data-prks-edit>
              <PrksButton size="sm" :disabled="busy || locked" :busy="picking === 'link'" data-place-link @click="addLink(region)">{{ t('pictures.place.link') }}</PrksButton>
              <PrksButton size="sm" :disabled="busy || locked" :busy="picking === 'same'" data-place-same @click="joinPlace(region)">{{ t('pictures.place.same') }}</PrksButton>
              <PrksButton v-if="region.same.length" size="sm" variant="ghost" :disabled="busy || locked" data-place-part @click="partPlace(region)">{{ t('pictures.place.part') }}</PrksButton>
            </div>
          </template>
        </li>
      </ol>
    </section>
    <p v-if="problem || (waits && !busy)" :id="problemId" class="prks-status prks-status--danger page-regions__problem" role="alert">
      {{ problem ? problem() : t('pictures.region.notSaved') }}
      <template v-if="waits && !busy">
        <PrksButton size="sm" data-region-retry @click="retry">{{ t('common.action.retry') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" @click="regions.forget()">{{ t('pictures.region.forget') }}</PrksButton>
      </template>
    </p>
  </div>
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
.page-regions__words { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
.page-regions__words > strong { font-weight: var(--weight-semibold); }
.page-regions__comment--none { color: var(--text-secondary); }
.page-regions section + section { margin-block-start: var(--space-lg); }
.page-regions__links { flex: 1 1 100%; margin: 0; padding: 0 var(--space-sm) var(--space-xs) calc(var(--space-sm) * 2 + 22px); font-size: var(--text-sm); list-style: none; }
.page-regions__links > li { display: flex; align-items: center; gap: var(--space-xs); min-width: 0; }
.page-regions__link { display: inline-flex; align-items: baseline; gap: var(--space-xs); min-width: 0; padding-block: var(--space-xs); color: var(--accent-text); overflow-wrap: anywhere; }
.page-regions__link > :first-child { flex: none; align-self: center; }
.page-regions__more { flex: 1 1 100%; padding: 0 var(--space-sm) var(--space-sm) calc(var(--space-sm) * 2 + 22px); }
.page-regions__tools { display: inline-flex; flex: none; margin-inline-start: auto; }
.page-regions__form { display: grid; flex: 1 1 100%; gap: var(--space-sm); min-width: 0; padding: var(--space-sm); }
.page-regions__field { display: grid; gap: var(--space-xs); font-size: var(--text-sm); }
.page-regions__field textarea { width: 100%; box-sizing: border-box; resize: vertical; }
.page-regions__actions, .page-regions__problem { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); }
.page-regions__problem { margin: var(--space-sm) 0 0; }
.page-regions__problem > p { flex: 1 1 100%; margin: 0; }
.page-regions__orphan { flex: 1 1 100%; margin: 0; padding: var(--space-xs) var(--space-sm); border-inline-start: 2px solid var(--border-strong); color: var(--text-secondary); overflow-wrap: anywhere; white-space: pre-wrap; }
@media (any-pointer: coarse) {
  .page-regions__show, .page-regions__link { min-height: 44px; }
  .page-regions__link { align-items: center; }
}
</style>
