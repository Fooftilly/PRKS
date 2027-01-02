<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { MoreFile } from '../../api/more-files'
import { requestFailureText } from '../../api/failure-text'
import { pictureSize } from '../../api/pictures'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { formatters, t, type LiveText } from '../../i18n'
import { pictureView, type PictureView } from '../pictures/viewer'
import FileProblem from './FileProblem.vue'

const props = defineProps<{ file: MoreFile }>()
const stage = ref<HTMLElement | null>(null)
const view = shallowRef<PictureView | null>(null)
const zoom = ref(0)
const failure = shallowRef<LiveText | null>(null)
const keysId = newDomId()
const end = new AbortController()
const percent = computed(() => zoom.value ? formatters().number(zoom.value, { style: 'percent', maximumFractionDigits: 0 }) : '')
const nothing = () => {}

async function open(): Promise<void> {
  failure.value = null
  try {
    const size = await pictureSize(props.file.asset_id, end.signal)
    const made = view.value ?? await pictureView(stage.value!, {
      zoomed: (ratio) => { zoom.value = ratio },
      failed: () => { failure.value = () => t('pictures.offline') },
      draws: () => false,
      placed: nothing, pressed: nothing, dragged: nothing, released: nothing, pinched: nothing, clicked: nothing,
    })
    if (end.signal.aborted) return made.destroy()
    view.value = made
    made.open(props.file.asset_id, size, 0)
  } catch (error) {
    if (!end.signal.aborted) failure.value = requestFailureText(error, () => t('pictures.offline'))
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const run = {
    ArrowLeft: () => view.value?.move(-0.2, 0), ArrowRight: () => view.value?.move(0.2, 0),
    ArrowUp: () => view.value?.move(0, -0.2), ArrowDown: () => view.value?.move(0, 0.2),
    '+': () => view.value?.zoomBy(1.4), '=': () => view.value?.zoomBy(1.4), '-': () => view.value?.zoomBy(1 / 1.4),
    '0': () => view.value?.fit(), '1': () => view.value?.fullSize(),
  }[event.key]
  if (!run) return
  event.preventDefault()
  run()
}

onMounted(open)
onBeforeUnmount(() => {
  end.abort()
  view.value?.destroy()
})
</script>

<template>
  <div class="file-picture">
    <div class="file-picture__bar" role="toolbar" :aria-label="t('pictures.toolbar')">
      <PrksIconButton :label="t('pictures.zoomOut')" :title="t('pictures.zoomOut')" @click="view?.zoomBy(1 / 1.4)"><PrksIcon name="minus" size="nav" /></PrksIconButton>
      <button type="button" class="prks-btn prks-btn--ghost prks-btn--sm file-picture__zoom" :aria-label="t('pictures.fullSize', { zoom: percent })" :title="t('pictures.fullSizeTitle')" @click="view?.fullSize()">{{ percent }}</button>
      <PrksIconButton :label="t('pictures.zoomIn')" :title="t('pictures.zoomIn')" @click="view?.zoomBy(1.4)"><PrksIcon name="plus" size="nav" /></PrksIconButton>
      <PrksIconButton :label="t('pictures.fit')" :title="t('pictures.fit')" @click="view?.fit()"><PrksIcon name="maximize" size="nav" /></PrksIconButton>
    </div>
    <div class="file-picture__stage">
      <div ref="stage" class="file-picture__view" tabindex="0" role="group" :aria-label="file.name" :aria-describedby="keysId" data-file-picture @keydown="onKeydown"></div>
      <p :id="keysId" class="prks-sr-only">{{ t('moreFiles.pictureKeys') }}</p>
      <FileProblem v-if="failure" class="file-picture__problem" :message="failure()" retry @again="open" />
    </div>
  </div>
</template>

<style scoped>
.file-picture { display: flex; flex: 1 1 0; flex-direction: column; min-height: 0; }
.file-picture__bar { display: flex; flex: none; align-items: center; gap: var(--space-xs); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); }
.file-picture__zoom { min-width: 4.5em; justify-content: center; font-variant-numeric: tabular-nums; }
.file-picture__stage { position: relative; flex: 1 1 0; min-height: 120px; background: var(--surface-muted); }
.file-picture__view { position: absolute; inset: 0; }
.file-picture__view:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.file-picture__problem { position: absolute; inset: 0; background: var(--surface-muted); }
</style>
