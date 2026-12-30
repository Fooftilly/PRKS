<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { TimeMark } from '../../api/recordings'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { clock } from '../places/place'
import { shapeText } from './shape-text'

const props = defineProps<{
  bars: readonly number[] | null
  /** Seconds. 0 while it is not known. */
  length: number
  time: number
  marks: readonly TimeMark[]
  /** A plain line for the position, without room for a shape. */
  line?: boolean
}>()
const emit = defineEmits<{ seek: [time: number]; toggle: [] }>()

const height = computed(() => (props.line ? 24 : 120))
const STEP = 5

const root = ref<HTMLElement | null>(null)
const width = ref(0)
let size: ResizeObserver | undefined
onMounted(() => {
  size = new ResizeObserver(([entry]) => { width.value = Math.floor(entry!.contentRect.width) })
  size.observe(root.value!)
})
onBeforeUnmount(() => size?.disconnect())

/** Fewer and thicker lines on a narrow page: each one shows the loudest bar of its part. */
const path = computed(() => {
  if (props.line) return ['M0,', height.value / 2, 'h', width.value].join('')
  const count = Math.floor(width.value / STEP)
  const bars = props.bars
  if (!count) return ''
  return Array.from({ length: count }, (_, line) => {
    const from = bars ? Math.floor(line * bars.length / count) : 0
    const loud = bars ? Math.max(...bars.slice(from, Math.max(from + 1, Math.floor((line + 1) * bars.length / count)))) : 0
    const half = Math.max(1, loud / 255 * (height.value / 2 - 2))
    return ['M', line * STEP + 1.5, ',', height.value / 2 - half, 'v', half * 2].join('')
  }).join('')
})

/** The time under a pointer that is still down. */
const dragged = ref<number | null>(null)
const now = computed(() => dragged.value ?? props.time)
const share = (time: number) => (props.length ? Math.min(1, Math.max(0, time / props.length)) : 0)

function timeAt(event: PointerEvent): number {
  const box = root.value!.getBoundingClientRect()
  return Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * props.length
}
function press(event: PointerEvent): void {
  if (event.button !== 0 || !props.length) return
  const mark = (event.target as HTMLElement).dataset.at
  if (mark) return emit('seek', Number(mark))
  root.value!.setPointerCapture(event.pointerId)
  dragged.value = timeAt(event)
}
function drag(event: PointerEvent): void {
  if (dragged.value !== null) dragged.value = timeAt(event)
}
function release(): void {
  const time = dragged.value
  dragged.value = null
  if (time !== null) emit('seek', time)
}

const STEPS: Readonly<Record<string, number>> = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -60, PageUp: 60 }
function key(event: KeyboardEvent): void {
  if (event.ctrlKey || event.altKey || event.metaKey) return
  if (event.key === ' ') emit('toggle')
  else if (event.key === 'Home') emit('seek', 0)
  else if (event.key === 'End') emit('seek', props.length)
  else if (event.key in STEPS) emit('seek', props.time + STEPS[event.key]!)
  else return
  event.preventDefault()
}

const describedBy = newDomId()
const words = computed(() => (props.bars && props.length ? shapeText(props.bars, props.length) : ''))
</script>

<template>
  <div class="sound-shape" :class="{ 'sound-shape--line': line }" dir="ltr">
    <div
      ref="root"
      class="sound-shape__line"
      role="slider"
      tabindex="0"
      data-sound-position
      :aria-label="line ? t('video.position') : t('sound.position')"
      aria-valuemin="0"
      :aria-valuemax="Math.floor(length)"
      :aria-valuenow="Math.floor(now)"
      :aria-valuetext="t('sound.positionText', { time: clock(now), length: clock(length) })"
      :aria-describedby="words ? describedBy : undefined"
      @pointerdown="press"
      @pointermove="drag"
      @pointerup="release"
      @pointercancel="dragged = null"
      @keydown="key"
    >
      <svg :width="width" :height="height" aria-hidden="true">
        <path :d="path" />
        <svg :width="width * share(now)" :height="height"><path class="sound-shape__played" :d="path" /></svg>
      </svg>
      <span
        v-for="mark in marks"
        :key="mark.id"
        class="sound-shape__mark"
        :data-at="mark.at_ms / 1000"
        :title="mark.name || clock(mark.at_ms / 1000)"
        :style="{ left: `${share(mark.at_ms / 1000) * 100}%` }"
      ></span>
    </div>
    <p v-if="words" :id="describedBy" class="prks-sr-only" dir="auto">{{ words }}</p>
    <div class="sound-shape__times" aria-hidden="true"><span>{{ clock(now) }}</span><span>{{ length ? clock(length) : '' }}</span></div>
  </div>
</template>

<style scoped>
.sound-shape__line {
  position: relative;
  height: 120px;
  cursor: pointer;
  touch-action: pan-y;
}
.sound-shape--line .sound-shape__line { height: 24px; }
.sound-shape--line .sound-shape__mark { top: 2px; bottom: 2px; }
.sound-shape__line:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 4px; }
.sound-shape__line > svg { display: block; }
.sound-shape path { fill: none; stroke: var(--status-not-started-border); stroke-width: 3; }
.sound-shape path.sound-shape__played { stroke: var(--accent); }
.sound-shape__mark {
  position: absolute;
  top: -4px;
  bottom: 0;
  width: 16px;
  margin-left: -8px;
  background: linear-gradient(var(--warning), var(--warning)) center / 2px 100% no-repeat;
}
.sound-shape__mark::before {
  position: absolute;
  top: 0;
  left: 3px;
  width: 10px;
  height: 10px;
  border-radius: var(--radius-round);
  background: var(--warning);
  content: '';
  pointer-events: none;
}
.sound-shape__times {
  display: flex;
  justify-content: space-between;
  margin-top: var(--space-xs);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
}
@media (forced-colors: active) {
  .sound-shape path { stroke: GrayText; }
  .sound-shape path.sound-shape__played { stroke: Highlight; }
  .sound-shape__mark { border-inline: 7px solid Canvas; background: CanvasText; }
}
</style>
