<script setup lang="ts">
/** The marked parts, drawn over the picture. The list beside the picture is the same for a screen reader and the keyboard. */
import { computed } from 'vue'
import type { PictureRegion } from '../../api/pictures'
import { REGION_INKS } from './region-colors'
import { hangs, MIDDLE, type Pin } from './pins'
import { onScreen, pointsOf, screenBox, type Matrix, type RegionShape } from './region-shape'

const props = defineProps<{
  regions: readonly PictureRegion[]
  /** The points among them. */
  pins: readonly Pin<PictureRegion>[]
  matrix: Matrix
  selected: string
  /** What the user draws now. */
  draft: RegionShape | null
  draftColor: PictureRegion['color']
  marking: boolean
}>()

/** Browsers draw thin lines badly when the units are as large as the picture. */
const UNITS = 10_000
const path = (region: RegionShape) => pointsOf(region).map(({ x, y }) => `${x * UNITS},${y * UNITS}`).join(' ')
const areas = computed(() => props.regions.filter(({ shape }) => shape !== 'point'))
const shapes = computed(() => areas.value.map((region) => ({ ...region, path: path(region), ink: REGION_INKS[region.color] })))
const place = computed(() => {
  const { a, b, c, d, e, f } = props.matrix
  return ['matrix(', [a / UNITS, b / UNITS, c / UNITS, d / UNITS, e, f].join(' '), ')'].join('')
})
const numbers = computed(() => areas.value.map((region) => {
  const { left, top } = screenBox(props.matrix, region)
  return { id: region.id, number: region.number, ink: REGION_INKS[region.color], place: `translate(${left} ${top})` }
}))

/** The body of a pin `width` pixels wide, with its tip at 0 0. */
const pinPath = (width: number) => {
  const side = width / 2 - 12
  if (side < 4) return ['M0 0L', -side - 9, '-13A12 12 0 0 1', -side, '-33H', side, 'A12 12 0 0 1', side + 9, '-13Z'].join(' ')
  const tip = Math.min(7, side)
  return ['M0 0L', -tip, '-9H', -side, 'A12 12 0 0 1', -side, '-33H', side, 'A12 12 0 0 1', side, '-9H', tip, 'Z'].join(' ')
}
const marks = computed(() => props.pins.map(({ at, label, width, down, regions }) => ({
  id: regions[0].id, label, path: pinPath(width), place: `translate(${at.x} ${at.y})`, turned: down ? 'scale(1 -1)' : undefined, middle: down ? MIDDLE : -MIDDLE,
  many: regions.length > 1, ids: regions.map(({ id }) => id).join(' '), ink: regions.length > 1 ? undefined : REGION_INKS[regions[0].color],
})))
const draftPin = computed(() => {
  if (props.draft?.shape !== 'point') return null
  const { x, y } = onScreen(props.matrix, pointsOf(props.draft)[0]!)
  const down = hangs({ x, y })
  return { x, y, turned: down ? 'scale(1 -1)' : undefined, middle: down ? MIDDLE : -MIDDLE }
})
</script>

<template>
  <svg class="region-layer" :class="{ 'region-layer--marking': marking }" aria-hidden="true">
    <g :transform="place">
      <g v-for="one in shapes" :key="one.id" :class="{ 'region-layer__one--selected': one.id === selected }" :data-region-shape="one.id">
        <polygon class="region-layer__edge" :points="one.path" />
        <polygon class="region-layer__shape" :points="one.path" :fill="one.color" :stroke="one.ink" />
      </g>
    </g>
    <g v-for="one in numbers" :key="one.id" :transform="one.place">
      <circle r="11" :fill="one.ink" />
      <text dy="0.36em">{{ one.number }}</text>
    </g>
    <g
      v-for="one in marks" :key="`pin-${one.id}`" :transform="one.place" class="region-layer__pin" :data-map-pin="one.ids"
      :class="{ 'region-layer__pin--many': one.many, 'region-layer__pin--selected': one.id === selected }"
    >
      <path :d="one.path" :fill="one.ink" :transform="one.turned" />
      <text dy="0.36em" :y="one.middle">{{ one.label }}</text>
    </g>
    <g v-if="draftPin" :transform="`translate(${draftPin.x} ${draftPin.y})`" class="region-layer__pin" data-region-draft>
      <path :d="pinPath(24)" :fill="REGION_INKS[draftColor]" :transform="draftPin.turned" />
      <circle :cy="draftPin.middle" r="4" />
    </g>
    <g v-else-if="draft" :transform="place" data-region-draft>
      <polygon class="region-layer__edge" :points="path(draft)" />
      <polygon class="region-layer__shape region-layer__shape--draft" :points="path(draft)" :fill="draftColor" :stroke="REGION_INKS[draftColor]" />
    </g>
  </svg>
</template>

<style scoped>
.region-layer { position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; pointer-events: none; }
.region-layer polygon { stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.region-layer__edge { fill: none; stroke: #fff; stroke-width: 4px; }
.region-layer__shape { fill-opacity: 0.12; stroke-width: 2px; }
.region-layer__one--selected .region-layer__edge { stroke-width: 7px; }
.region-layer__one--selected .region-layer__shape { fill-opacity: 0.2; stroke-width: 4px; }
.region-layer__shape--draft { stroke-dasharray: 6 4; }
.region-layer--marking > g:not([data-region-draft]) { opacity: 0.5; }
.region-layer circle { stroke: #fff; stroke-width: 1px; }
.region-layer__pin path { stroke: #fff; stroke-width: 1.5px; stroke-linejoin: round; }
.region-layer__pin--many path { fill: #334155; }
.region-layer__pin--selected path { stroke-width: 3px; }
.region-layer__pin circle { fill: #fff; }
.region-layer text { fill: #fff; font-size: var(--text-xs); font-weight: var(--weight-semibold); text-anchor: middle; }
</style>
