<script setup lang="ts">
/** The drawn cover of a file, for the time without a picture. The title beside it says the same to a screen reader. */
import { computed } from 'vue'
import { mainDirection } from '../i18n/bidi'
import { creditLine, drawnCover, titleLines } from './drawn-cover'

const props = defineProps<{ title: string; type?: string; credit?: string; year?: string; video?: boolean; noFile?: boolean }>()

const cover = computed(() => drawnCover(props.title, props.type))
const paper = computed(() => props.video ? '#1e293b' : cover.value.paper)
const ink = computed(() => props.video ? '#e2e8f0' : cover.value.ink)
const lines = computed(() => titleLines(props.title))
const facts = computed(() => creditLine(props.credit ?? '', props.year ?? ''))
const direction = computed(() => mainDirection(props.title))
const x = computed(() => direction.value === 'rtl' ? 107 : 13)
const HOLES = Array.from({ length: 7 }, (_, i) => `M${6 + i * 16} 7h8v5h-8zM${6 + i * 16} 144h8v5h-8z`).join('')
</script>

<template>
  <svg class="drawn-cover" viewBox="0 0 120 156" aria-hidden="true" focusable="false" fill="none">
    <rect width="120" height="156" :fill="paper" />
    <template v-if="video">
      <g class="drawn-cover__art">
        <path :d="cover.art" :fill="cover.line ? 'none' : ink" :stroke="cover.line ? ink : 'none'" :stroke-width="cover.line ?? 0" stroke-opacity=".3" fill-opacity=".3" />
        <circle cx="60" cy="114" r="19" :fill="paper" :stroke="ink" stroke-width="1.6" />
        <path d="M54 105l15 9-15 9z" :fill="ink" />
      </g>
      <path :d="HOLES" :fill="ink" fill-opacity=".45" />
    </template>
    <template v-else>
      <path class="drawn-cover__art" :d="cover.art" :fill="cover.line ? 'none' : ink" :stroke="cover.line ? ink : 'none'" :stroke-width="cover.line ?? 0" stroke-opacity=".55" fill-opacity=".75" />
      <rect v-if="noFile" class="drawn-cover__frame" x="0" y="0" width="120" height="156" :stroke="ink" stroke-dasharray="7 5" />
      <path v-else d="M0 0v156" :stroke="ink" stroke-width="7" />
    </template>
    <g class="drawn-cover__text" :fill="ink" :direction="direction">
      <text v-for="(line, i) in lines" :key="i" :x="x" :y="26 + i * 14" font-size="12" font-weight="700">{{ line }}</text>
      <text v-if="facts" :x="x" :y="30 + lines.length * 14" font-size="9">{{ facts }}</text>
    </g>
  </svg>
</template>
