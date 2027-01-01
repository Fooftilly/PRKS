<script setup lang="ts">
/** Two pictures that move and zoom together, side by side or with a line between them. */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { atLibrary, pictureSize, type PicturePage, type ShownPicture } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { formatters, t, type LiveText } from '../../i18n'
import { after, back, byPoints, fromMatrix, inside, nearly, toMatrix, type Pair, type Similarity } from './compare'
import type { ComparedFile } from './compare-with'
import { inPicture, onScreen, type Box, type Matrix, type Point } from './region-shape'
import { pictureView, type PictureView } from './viewer'

const props = defineProps<{ first: ComparedFile; second: ComparedFile }>()
const emit = defineEmits<{ close: []; /** The number of the page that each side shows. */ pages: [numbers: readonly [number, number]] }>()

type Which = 0 | 1
const SIDES = [0, 1] as const
const files = [props.first, props.second] as const
const shapeId = newDomId()
const keysId = newDomId()
const hintId = newDomId()
const root = ref<HTMLElement | null>(null)
const hosts = ref<HTMLElement[]>([])
const mode = ref<'slider' | 'beside'>('slider')
const split = ref(50)

interface Side {
  /** The page on the screen, and where it stood last. */
  page: string
  at: number
  zoom: number
  view: PictureView | null
  size: ShownPicture | null
  /** Where the picture stands in its half. Null until it does. */
  matrix: Matrix | null
  problem: LiveText | null
  /** The part that the picture shows as soon as it stands in its half. */
  wanted: Box | null
  asked: AbortController
}
const sides = files.map(({ page, pages }) => shallowReactive<Side>({
  page, at: Math.max(0, pages.findIndex((one) => one.asset_id === page)), zoom: 0, view: null, size: null, matrix: null, problem: null, wanted: null, asked: new AbortController(),
})) as [Side, Side]
const shows = (side: Which) => !!sides[side].matrix && !sides[side].problem
/** The side that the buttons for both are about: `side`, unless only the other one shows its picture. */
const shownSide = (side: Which): Which => {
  const other = side ? 0 : 1
  return !shows(side) && shows(other) ? other : side
}
const percent = computed(() => {
  const { zoom } = sides[shownSide(0)]
  return zoom ? formatters().number(zoom, { style: 'percent', maximumFractionDigits: 0 }) : ''
})
/** A page that somebody deleted gives way to the one that stands in its place. */
function pageOf(side: Which): PicturePage {
  const { pages } = files[side]
  const { page, at } = sides[side]
  return pages.find((one) => one.asset_id === page) ?? pages[Math.min(at, pages.length - 1)]!
}
const nameOf = (side: Which) => (files[0].title === files[1].title ? pageOf(side).name : files[side].title)
const labelOf = (side: Which) => t(side ? 'pictures.compare.second' : 'pictures.compare.first', { name: nameOf(side) })

const numberOf = (side: Which) => files[side].pages.indexOf(pageOf(side)) + 1
watch(() => [numberOf(0), numberOf(1)] as const, (numbers) => { emit('pages', numbers) }, { immediate: true })

/** How the second picture lies on the first one. */
const fit = shallowRef<Similarity | null>(null)
/** The side that the user moves. The other one follows. */
let leader: Which = 0

function follow(): void {
  if (aligning.value || !fit.value) return
  const [first, second] = sides
  const [from, to] = leader ? [second, first] : [first, second]
  if (!from.matrix || !to.matrix || !from.size || !to.size) return
  const there = toMatrix(after(fromMatrix(from.matrix, from.size), leader ? back(fit.value) : fit.value), to.size)
  if (!nearly(there, to.matrix)) to.view?.follow(there)
}
function lead(side: Which): void {
  if (leader === side) return
  // The one that still glides stops where the other one is.
  follow()
  leader = side
}

function dropPoints(): void {
  points[0] = []
  points[1] = []
  kept = [[], []]
  tooNear.value = false
}
function startFit(): void {
  const [first, second] = sides
  if (first.size && second.size) fit.value = inside({ ...first.size, turn: pageOf(0).turn }, { ...second.size, turn: pageOf(1).turn })
}
/** An alignment that ended leaves the picture turned, and a new page beside it would turn with it. */
function straighten(side: Which): void {
  const { matrix, view } = sides[side]
  const { turn } = pageOf(side)
  if (matrix && Math.cos(Math.atan2(matrix.b, matrix.a) - turn * Math.PI / 180) < 1 - 1e-9) view?.turn(turn)
}

async function show(side: Which, again = false): Promise<void> {
  const own = sides[side]
  own.asked.abort()
  own.asked = new AbortController()
  const { signal } = own.asked
  const page = pageOf(side)
  // A part of a page that somebody deleted is none of the page in its place.
  if (own.page !== page.asset_id) own.wanted = null
  own.page = page.asset_id
  Object.assign(own, { matrix: null, size: null, problem: null })
  fit.value = null
  if (!again) dropPoints()
  try {
    const size = await pictureSize(page.asset_id, signal, atLibrary(page))
    if (signal.aborted) return
    const view = own.view ?? await pictureView(hosts.value[side]!, {
      // Without a size, the viewer still has the picture of the page before.
      zoomed: (ratio) => { if (own.size) own.zoom = ratio },
      failed: () => { if (own.size) own.problem = () => t('pictures.offline') },
      placed: (matrix) => {
        if (!own.size) return
        own.matrix = matrix
        follow()
        const box = own.wanted
        // The viewer is still at work on the picture that it opened.
        if (box) requestAnimationFrame(() => {
          if (own.wanted !== box) return
          own.wanted = null
          showPart(side, box)
        })
      },
      draws: () => false,
      pressed: () => {}, dragged: () => {}, released: () => {}, pinched: () => {},
      clicked: (point) => { if (aligning.value && own.matrix) setPoint(side, point) },
    })
    if (signal.aborted) {
      if (view !== own.view) view.destroy()
      return
    }
    own.view = view
    own.size = size
    startFit()
    straighten(side ? 0 : 1)
    view.open(page.asset_id, size, page.turn)
  } catch (error) {
    if (!signal.aborted) own.problem = requestFailureText(error, () => t('pictures.offline'))
  }
}
/** Asks again for what did not come. A picture that already opened keeps how the two lie on each other. */
function retry(side: Which): void {
  const own = sides[side]
  // The press on the button made this side the leader, and the other one may show what the user looks at.
  leader = side ? 0 : 1
  if (!own.view || !own.size) return void show(side, true)
  const page = pageOf(side)
  Object.assign(own, { matrix: null, problem: null })
  own.view.open(page.asset_id, own.size, page.turn)
}
useConnected(() => { for (const side of SIDES) if (sides[side].problem) retry(side) })
function step(side: Which, by: number): void {
  const at = sides[side].at + by
  if (!files[side].pages[at]) return
  Object.assign(sides[side], { page: files[side].pages[at]!.asset_id, at, wanted: null })
  leader = side ? 0 : 1
  void show(side)
}
function showPart(side: Which, box: Box): void {
  lead(side)
  sides[side].view?.show(box)
}
defineExpose({
  /** A link leads to a place of the second picture. `page` counts from 1. */
  showInSecond(page: number, box: Box | null): void {
    const own = sides[1]
    const by = page - 1 - own.at
    if (by) step(1, by)
    own.wanted = own.matrix ? null : box
    if (box && own.matrix) showPart(1, box)
  },
})
// Another pane or member can move, turn, delete or save the pages meanwhile.
for (const side of SIDES) {
  watch(() => files[side].pages.findIndex((one) => one.asset_id === sides[side].page), (at) => { if (at >= 0) sides[side].at = at })
  watch(() => {
    const { asset_id: id, turn, url } = pageOf(side)
    return [id, turn, url] as const
  }, ([id, turn, url], [before, turned, was]) => {
    // A step to another page shows it by itself.
    if (sides[side].page !== id || (id === before && (turn !== turned || url !== was))) void show(side)
  })
}

// The same two points

const aligning = ref(false)
const tooNear = ref(false)
/** Pixels of the pictures, two for each at most. */
const points = reactive<[Point[], Point[]]>([[], []])
/** What the points were when the user began to set them. */
let kept: [Point[], Point[]] = [[], []]
let shownAs: 'slider' | 'beside' = 'slider'
const complete = computed(() => SIDES.every((side) => shows(side) && points[side].length === 2))
const pins = (side: Which) => {
  const { matrix, size } = sides[side]
  return matrix && size ? points[side].map(({ x, y }) => onScreen(matrix, { x: x / size.width, y: y / size.height })) : []
}

function align(): void {
  kept = [[...points[0]], [...points[1]]]
  shownAs = mode.value
  mode.value = 'beside'
  tooNear.value = false
  aligning.value = true
  void nextTick(() => hosts.value[0]?.focus())
}
/** `at` counts the pixels of the half. A third point takes the place of the nearest one. */
function setPoint(side: Which, at: Point): void {
  const { matrix, size } = sides[side]
  if (!matrix || !size) return
  const { x, y } = inPicture(matrix, at)
  if (x < 0 || y < 0 || x > 1 || y > 1) return
  const point = { x: x * size.width, y: y * size.height }
  const own = points[side]
  tooNear.value = false
  if (own.length < 2) own.push(point)
  else {
    const [one, other] = own.map((held) => Math.hypot(held.x - point.x, held.y - point.y)) as [number, number]
    own.splice(one < other ? 0 : 1, 1, point)
  }
}
function endAligning(): void {
  aligning.value = false
  mode.value = shownAs
  leader = 0
  void nextTick(() => {
    follow()
    root.value?.querySelector<HTMLElement>('[data-align]')?.focus()
  })
}
function useFit(): void {
  const next = byPoints(points[0] as unknown as Pair, points[1] as unknown as Pair)
  if (!next) {
    tooNear.value = true
    return
  }
  fit.value = next
  endAligning()
}
function cancelAligning(): void {
  points[0] = kept[0]
  points[1] = kept[1]
  endAligning()
}
function resetFit(): void {
  dropPoints()
  startFit()
  endAligning()
}

// Keys

function onKeydown(event: KeyboardEvent, side: Which): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const { view } = sides[side]
  const run = {
    ArrowLeft: () => view?.move(-0.2, 0), ArrowRight: () => view?.move(0.2, 0),
    ArrowUp: () => view?.move(0, -0.2), ArrowDown: () => view?.move(0, 0.2),
    '+': () => view?.zoomBy(1.4), '=': () => view?.zoomBy(1.4), '-': () => view?.zoomBy(1 / 1.4),
    '0': () => view?.fit(), '1': () => view?.fullSize(),
    PageDown: () => step(side, 1), PageUp: () => step(side, -1),
    ...(aligning.value ? { Enter: () => setPoint(side, { x: hosts.value[side]!.clientWidth / 2, y: hosts.value[side]!.clientHeight / 2 }) } : {}),
  }[event.key]
  if (!run) return
  event.preventDefault()
  lead(side)
  run()
}
function onEscape(): void {
  if (aligning.value) cancelAligning()
  else emit('close')
}
function both(run: (view: PictureView) => void): void {
  lead(shownSide(leader))
  const { view } = sides[leader]
  if (view) run(view)
}

// The line between them

const stage = ref<HTMLElement | null>(null)
const dragging = ref(false)
function dragLine(event: PointerEvent): void {
  if (!dragging.value) return
  const { left, width } = stage.value!.getBoundingClientRect()
  split.value = Math.round(Math.min(100, Math.max(0, (event.clientX - left) / width * 100)) * 10) / 10
}
function startLine(event: PointerEvent): void {
  dragging.value = true
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
}
function lineKey(event: KeyboardEvent): void {
  const to = { ArrowLeft: split.value - 2, ArrowDown: split.value - 2, ArrowRight: split.value + 2, ArrowUp: split.value + 2, Home: 0, End: 100 }[event.key]
  if (to === undefined) return
  event.preventDefault()
  split.value = Math.min(100, Math.max(0, to))
}

onMounted(() => {
  void show(0)
  void show(1)
  hosts.value[0]?.focus({ preventScroll: true })
})
onBeforeUnmount(() => {
  for (const { asked, view } of sides) {
    asked.abort()
    view?.destroy()
  }
})
</script>

<template>
  <div ref="root" class="compare" role="group" :aria-label="t('pictures.compare.title')" data-compare @keydown.esc.stop.prevent="onEscape">
    <div class="compare__bar" role="toolbar" :aria-label="t('pictures.compare.title')">
      <span class="compare__group">
        <PrksIconButton :label="t('pictures.zoomOut')" :title="t('pictures.zoomOut')" @click="both((view) => view.zoomBy(1 / 1.4))"><PrksIcon name="minus" size="nav" /></PrksIconButton>
        <span class="compare__zoom" data-compare-zoom>{{ percent }}</span>
        <PrksIconButton :label="t('pictures.zoomIn')" :title="t('pictures.zoomIn')" data-compare-in @click="both((view) => view.zoomBy(1.4))"><PrksIcon name="plus" size="nav" /></PrksIconButton>
        <PrksIconButton :label="t('pictures.fit')" :title="t('pictures.fit')" @click="both((view) => view.fit())"><PrksIcon name="maximize" size="nav" /></PrksIconButton>
      </span>
      <PrksChoiceGroup v-if="!aligning" :id="shapeId" v-model="mode" :label="t('pictures.compare.how')" :choices="(['slider', 'beside'] as const)" :label-for="(one) => t(one === 'slider' ? 'pictures.compare.slider' : 'pictures.compare.beside')" :disabled="false" />
      <PrksButton v-if="!aligning" size="sm" icon="crosshair" data-align :disabled="!fit" @click="align">{{ t('pictures.compare.align') }}</PrksButton>
      <PrksIconButton class="compare__end" :label="t('pictures.compare.end')" :title="t('pictures.compare.end')" data-compare-end @click="emit('close')"><PrksIcon name="x" size="nav" /></PrksIconButton>
    </div>
    <div v-if="aligning" class="compare__align" data-aligning>
      <p :id="hintId">{{ t('pictures.compare.alignHint') }} <span class="compare__keys">{{ t('pictures.compare.alignKeys') }}</span></p>
      <p role="status" data-align-points>{{ t('pictures.compare.points', { first: points[0].length, second: points[1].length }) }}</p>
      <p v-if="tooNear" class="prks-status prks-status--danger" role="alert">{{ t('pictures.compare.tooNear') }}</p>
      <span class="compare__group">
        <PrksButton size="sm" variant="primary" data-align-use :disabled="!complete" @click="useFit">{{ t('pictures.compare.use') }}</PrksButton>
        <PrksButton v-if="kept[0].length" size="sm" data-align-reset @click="resetFit">{{ t('pictures.compare.reset') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" @click="cancelAligning">{{ t('common.action.cancel') }}</PrksButton>
      </span>
    </div>
    <div ref="stage" class="compare__stage" :class="`compare__stage--${mode}`" dir="ltr">
      <div
        v-for="side in SIDES" :key="side" class="compare__side" :class="{ 'compare__side--second': side === 1 }" :data-compare-side="side"
        @pointerdown.capture="lead(side)" @wheel.capture.passive="lead(side)"
      >
        <div
          ref="hosts" class="compare__view" :class="{ 'compare__view--points': aligning, 'compare__view--waits': !sides[side].matrix }" tabindex="0" role="group" :aria-label="labelOf(side)" :aria-describedby="aligning ? hintId : keysId"
          :style="side === 1 && mode === 'slider' ? { clipPath: `inset(0 0 0 ${split}%)` } : {}" @keydown="onKeydown($event, side)" @focus="lead(side)"
        ></div>
        <div v-if="sides[side].problem" class="compare__problem" :style="mode === 'slider' ? { [side ? 'left' : 'right']: `${side ? split : 100 - split}%` } : {}" role="alert">
          <p>{{ sides[side].problem!() }}</p>
          <PrksButton size="sm" @click="retry(side)">{{ t('common.action.retry') }}</PrksButton>
        </div>
        <template v-if="aligning">
          <span class="compare__cross" aria-hidden="true"></span>
          <span v-for="(pin, number) in pins(side)" :key="number" class="compare__pin" :style="{ left: `${pin.x}px`, top: `${pin.y}px` }" data-align-pin aria-hidden="true">{{ number + 1 }}</span>
        </template>
        <div class="compare__name">
          <span class="compare__title" dir="auto">{{ nameOf(side) }}</span>
          <template v-if="files[side].pages.length > 1">
            <PrksIconButton variant="ghost" :label="t('pictures.compare.previousOf', { name: nameOf(side) })" :title="t('pictures.previous')" :disabled="sides[side].at === 0" data-compare-previous @click="step(side, -1)"><PrksIcon name="chevron-left" size="sm" /></PrksIconButton>
            <span role="status" class="compare__page">{{ t('pictures.compare.pageOf', { page: sides[side].at + 1, count: files[side].pages.length }) }}</span>
            <PrksIconButton variant="ghost" :label="t('pictures.compare.nextOf', { name: nameOf(side) })" :title="t('pictures.next')" :disabled="sides[side].at === files[side].pages.length - 1" data-compare-next @click="step(side, 1)"><PrksIcon name="chevron-right" size="sm" /></PrksIconButton>
          </template>
        </div>
      </div>
      <div
        v-if="mode === 'slider'" class="compare__line" :style="{ left: `${split}%` }" role="slider" tabindex="0" data-compare-line
        :aria-label="t('pictures.compare.line')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(split)"
        @pointerdown.prevent="startLine" @pointermove="dragLine" @pointerup="dragging = false" @pointercancel="dragging = false" @keydown="lineKey"
      ><span class="compare__grip" aria-hidden="true"><PrksIcon name="chevrons-left-right" size="sm" /></span></div>
    </div>
    <p :id="keysId" class="prks-sr-only">{{ t('pictures.compare.keys') }}</p>
  </div>
</template>

<style scoped>
.compare { position: absolute; z-index: 5; inset: 0; display: flex; flex-direction: column; background: var(--surface); }
.compare__bar { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-block-end: 1px solid var(--border); }
.compare__bar :deep(.prks-field) { flex: 0 0 15rem; margin: 0; }
.compare__bar :deep(.prks-choice-group) { grid-auto-flow: row; grid-template-columns: 1fr 1fr; }
.compare__bar :deep(.prks-field__label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.compare__group { display: inline-flex; align-items: center; gap: var(--space-xs); }
.compare__zoom { min-width: 3.5em; color: var(--text-secondary); font-size: var(--text-sm); font-variant-numeric: tabular-nums; text-align: center; }
.compare__end { margin-inline-start: auto; }
.compare__align { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-xs) var(--space-sm); border-block-end: 1px solid var(--border); background: var(--surface-selected); font-size: var(--text-sm); }
.compare__align > p { margin: 0; }
.compare__align > p:first-child { flex: 1 1 18rem; }
.compare__stage { position: relative; flex: 1 1 0; min-height: 120px; background: var(--surface-muted); }
.compare__stage--beside { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: var(--border-strong); }
.compare__side { position: relative; min-width: 0; min-height: 0; overflow: clip; background: var(--surface-muted); }
.compare__stage--slider > .compare__side { position: absolute; inset: 0; }
.compare__stage--slider > .compare__side--second { background: none; pointer-events: none; }
.compare__stage--slider > .compare__side--second > * { pointer-events: auto; }
.compare__view { position: absolute; inset: 0; background: var(--surface-muted); }
.compare__view--waits > :deep(*) { visibility: hidden; }
.compare__view--points :deep(*) { cursor: crosshair; }
.compare__view:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
/* The arrow keys move the picture under the cross, and Enter takes the point there. */
.compare__cross { position: absolute; top: 50%; left: 50%; display: none; width: 25px; height: 25px; translate: -50% -50%; background: linear-gradient(var(--accent), var(--accent)) center / 1px 100% no-repeat, linear-gradient(var(--accent), var(--accent)) center / 100% 1px no-repeat; pointer-events: none; }
.compare__view:focus-visible ~ .compare__cross { display: block; }
.compare__pin { position: absolute; display: grid; place-items: center; box-sizing: border-box; width: 24px; height: 24px; translate: -50% -50%; border: 2px solid #fff; border-radius: 50%; background: rgb(20 60 120 / 70%); color: #fff; font-size: var(--text-xs); font-weight: var(--weight-semibold); pointer-events: none; }
.compare__name { position: absolute; top: var(--space-xs); left: var(--space-xs); display: inline-flex; align-items: center; box-sizing: border-box; max-width: calc(100% - 2 * var(--space-xs)); min-height: 28px; padding-inline: var(--space-sm); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); font-size: var(--text-sm); }
.compare__stage--slider .compare__name { max-width: calc(50% - var(--space-sm)); }
.compare__stage--slider > .compare__side--second > .compare__name { right: var(--space-xs); left: auto; }
.compare__title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.compare__page { flex: none; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.compare__line { position: absolute; inset-block: 0; display: grid; place-items: center; width: 28px; translate: -50% 0; cursor: ew-resize; touch-action: none; }
.compare__line::before { content: ""; position: absolute; inset-block: 0; left: 50%; width: 3px; translate: -50% 0; background: var(--surface); box-shadow: 0 0 0 1px var(--border-strong); }
.compare__grip { position: relative; display: grid; place-items: center; box-sizing: border-box; width: 28px; height: 28px; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--surface); color: var(--accent-text); }
.compare__line:focus-visible { outline: none; }
.compare__line:focus-visible > .compare__grip { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.compare__problem { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: var(--space-sm); padding-block: var(--space-md); overflow: hidden; background: var(--surface-muted); text-align: center; }
.compare__problem > p { margin: 0; padding-inline: var(--space-md); }
@container prks-pdf-pane (max-width: 640px) {
  .compare__stage--beside { grid-template-columns: none; grid-template-rows: 1fr 1fr; }
}
@media (hover: none) {
  .compare__keys { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@media (any-pointer: coarse) {
  .compare__line { width: 44px; }
  .compare__grip { width: 36px; height: 36px; }
}
</style>
