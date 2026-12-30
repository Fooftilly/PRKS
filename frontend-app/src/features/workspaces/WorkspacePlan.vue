<script setup lang="ts">
/** A small plan of the panes of a layout. The words beside it say the same, so screen readers skip it. */
import { computed } from 'vue'
import type { PersistedWorkspace } from '../../workspace/persisted'
import { planPanes, type PaneSign, type PlanPane } from './plan'

const props = defineProps<{
  layout: PersistedWorkspace
  /** The panes slide into place once. */
  enter?: boolean
}>()

const WIDTH = 84
const HEIGHT = 48
const GAP = 2
/** Signs in more panes than this would be too small to read. */
const MOST_WITH_SIGNS = 4

const SIGNS: Record<PaneSign, string> = {
  page: 'M6 3h8l4 4v14H6z M14 3v4h4',
  video: 'M7 5l12 7-12 7z',
  notes: 'M3 5h18 M3 10h18 M3 15h18 M3 20h10',
  graph: 'M12 7v3 M9.5 15l-2 2 M14.5 15l2 2 M12 3a2 2 0 1 0 0 4a2 2 0 1 0 0-4 M12 10a3 3 0 1 0 0 6a3 3 0 1 0 0-6 M6 16.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4 M18 16.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4',
  list: 'M4 6h2 M9 6h11 M4 12h2 M9 12h11 M4 18h2 M9 18h11',
  record: 'M4 5h9 M4 11h16 M4 15h16 M4 19h12',
}

const panes = computed(() => planPanes(props.layout))

function drawn(pane: PlanPane) {
  const box = {
    x: GAP + pane.x * (WIDTH - GAP),
    y: GAP + pane.y * (HEIGHT - GAP),
    width: Math.max(1, pane.width * (WIDTH - GAP) - GAP),
    height: Math.max(1, pane.height * (HEIGHT - GAP) - GAP),
  }
  const size = Math.min(26, box.width - 4, box.height - 4)
  const sign = panes.value.length <= MOST_WITH_SIGNS && size > 5
    ? { x: box.x + (box.width - size) / 2, y: box.y + (box.height - size) / 2, width: size, height: size }
    : null
  const from = pane.x === 0 ? 'left' : pane.y > 0 ? 'bottom' : 'right'
  return { box, sign, from }
}
</script>

<template>
  <svg class="prks-workspace-plan" :class="{ 'prks-workspace-plan--enter': enter }" :viewBox="`0 0 ${WIDTH} ${HEIGHT}`" aria-hidden="true" focusable="false">
    <rect class="prks-workspace-plan__frame" x="0.5" y="0.5" :width="WIDTH - 1" :height="HEIGHT - 1" />
    <template v-for="pane in panes" :key="pane.id">
      <g v-for="{ box, sign, from } in [drawn(pane)]" :key="from" class="prks-workspace-plan__pane" :data-from="from" :data-sign="pane.sign">
        <rect v-bind="box" />
        <svg v-if="sign" v-bind="sign" viewBox="0 0 24 24"><path :d="SIGNS[pane.sign]" /></svg>
      </g>
    </template>
  </svg>
</template>
