<script setup lang="ts">
import { useTimeoutFn } from '@vueuse/core'
import { ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import type { NotesOpeningState } from './research-note-session'

const props = defineProps<{ state: NotesOpeningState }>()

// A note that opens at once shows no picture: it would only flicker.
const slow = ref(false)
const { start } = useTimeoutFn(() => { slow.value = true }, 300, { immediate: false })
watch(() => props.state.phase, (phase) => {
  slow.value = false
  if (phase === 'opening') start()
}, { immediate: true })

const TOOLS = [
  'bold', 'italic', 'heading', 'quote', 'list', 'list-ordered', 'link', 'image',
  'lightbulb', 'message-square', 'eye', 'columns-2', 'maximize-2', 'circle-help',
]
</script>

<template>
  <div class="notes-opening" data-prks-role="work-notes-opening">
    <template v-if="state.phase === 'failed'">
      <div class="notes-opening__failed">
        <PrksInlineMessage tone="error" status>{{ t('work.notes.openFailed') }}</PrksInlineMessage>
        <PrksButton size="sm" @click="state.retry?.()">{{ t('work.notes.openRetry') }}</PrksButton>
      </div>
      <div
        class="notes-opening__text"
        data-prks-role="work-notes-readonly"
        role="region"
        tabindex="0"
        :aria-label="t('work.surface.researchNotes')"
      >{{ state.text }}</div>
    </template>
    <template v-else>
      <div class="notes-opening__tools" aria-hidden="true">
        <span v-for="tool in TOOLS" :key="tool"><PrksIcon :name="tool" size="sm" /></span>
      </div>
      <p class="notes-opening__label" role="status">{{ slow ? t('work.notes.opening') : '' }}</p>
      <svg
        v-if="slow"
        class="notes-opening__picture"
        viewBox="0 0 300 176"
        width="300"
        height="176"
        fill="none"
        aria-hidden="true"
      >
        <path class="notes-opening-line-0" d="M16 26h150" stroke="var(--notes-opening-heading)" stroke-width="9" />
        <path class="notes-opening-line-1" d="M16 50h268" stroke="var(--border-strong)" stroke-width="7" />
        <path class="notes-opening-line-2" d="M16 68h244" stroke="var(--border-strong)" stroke-width="7" />
        <path class="notes-opening-line-3" d="M16 86h258" stroke="var(--border-strong)" stroke-width="7" />
        <path class="notes-opening-line-4" d="M16 116h112" stroke="var(--notes-opening-heading)" stroke-width="9" />
        <path class="notes-opening-line-5" d="M16 140h262" stroke="var(--border-strong)" stroke-width="7" />
        <path class="notes-opening-line-6" d="M16 158h226" stroke="var(--border-strong)" stroke-width="7" />
        <g class="notes-opening-pen">
          <g class="notes-opening-tip">
            <path d="M0 0l3-9L16-22l6 6L9-3z" fill="var(--bg-color)" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" />
            <path d="M3-9l6 6" stroke="var(--accent)" stroke-width="2" />
          </g>
        </g>
      </svg>
    </template>
  </div>
</template>

<style scoped>
.notes-opening {
  --notes-opening-heading: color-mix(in srgb, var(--text-tertiary) 60%, var(--bg-color));
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-color);
}
.notes-opening__tools {
  display: flex;
  flex-wrap: wrap;
  flex-shrink: 0;
  height: var(--control-height-md);
  overflow: hidden;
  border-bottom: 1px solid var(--border);
  color: var(--text-tertiary);
  background: var(--surface-muted);
  opacity: 0.6;
}
.notes-opening__tools span {
  flex: 1 1 32px;
  max-width: 44px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.notes-opening__label {
  min-height: 1.5em;
  margin: var(--space-md) var(--space-md) 0;
  color: var(--text-secondary);
}
.notes-opening__picture {
  max-width: 100%;
  height: auto;
  flex-shrink: 0;
}
.notes-opening__failed {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border-bottom: 1px solid var(--border);
}
.notes-opening__text {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--space-md);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.notes-opening__text:focus-visible { outline-offset: -2px; }

.notes-opening-line-0 {
  stroke-dasharray: 150;
  animation: notes-opening-line-0 6s linear infinite;
}
@keyframes notes-opening-line-0 {
  0%, 4% { stroke-dashoffset: 150; opacity: 1; }
  9.80%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 150; opacity: 0; }
}
.notes-opening-line-1 {
  stroke-dasharray: 268;
  animation: notes-opening-line-1 6s linear infinite;
}
@keyframes notes-opening-line-1 {
  0%, 11% { stroke-dashoffset: 268; opacity: 1; }
  21.37%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 268; opacity: 0; }
}
.notes-opening-line-2 {
  stroke-dasharray: 244;
  animation: notes-opening-line-2 6s linear infinite;
}
@keyframes notes-opening-line-2 {
  0%, 22.57% { stroke-dashoffset: 244; opacity: 1; }
  32.01%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 244; opacity: 0; }
}
.notes-opening-line-3 {
  stroke-dasharray: 258;
  animation: notes-opening-line-3 6s linear infinite;
}
@keyframes notes-opening-line-3 {
  0%, 33.21% { stroke-dashoffset: 258; opacity: 1; }
  43.19%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 258; opacity: 0; }
}
.notes-opening-line-4 {
  stroke-dasharray: 112;
  animation: notes-opening-line-4 6s linear infinite;
}
@keyframes notes-opening-line-4 {
  0%, 44.39% { stroke-dashoffset: 112; opacity: 1; }
  48.72%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 112; opacity: 0; }
}
.notes-opening-line-5 {
  stroke-dasharray: 262;
  animation: notes-opening-line-5 6s linear infinite;
}
@keyframes notes-opening-line-5 {
  0%, 49.92% { stroke-dashoffset: 262; opacity: 1; }
  60.06%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 262; opacity: 0; }
}
.notes-opening-line-6 {
  stroke-dasharray: 226;
  animation: notes-opening-line-6 6s linear infinite;
}
@keyframes notes-opening-line-6 {
  0%, 61.26% { stroke-dashoffset: 226; opacity: 1; }
  70%, 84% { stroke-dashoffset: 0; opacity: 1; }
  93% { stroke-dashoffset: 0; opacity: 0; }
  93.01%, 100% { stroke-dashoffset: 226; opacity: 0; }
}
.notes-opening-pen {
  opacity: 0;
  animation: notes-opening-pen 6s linear infinite;
}
@keyframes notes-opening-pen {
  0% { transform: translate(16px, 26px); opacity: 0; }
  2% { transform: translate(16px, 26px); opacity: 1; }
  4% { transform: translate(16px, 26px); opacity: 1; }
  9.80% { transform: translate(166px, 26px); opacity: 1; }
  11% { transform: translate(16px, 50px); opacity: 1; }
  21.37% { transform: translate(284px, 50px); opacity: 1; }
  22.57% { transform: translate(16px, 68px); opacity: 1; }
  32.01% { transform: translate(260px, 68px); opacity: 1; }
  33.21% { transform: translate(16px, 86px); opacity: 1; }
  43.19% { transform: translate(274px, 86px); opacity: 1; }
  44.39% { transform: translate(16px, 116px); opacity: 1; }
  48.72% { transform: translate(128px, 116px); opacity: 1; }
  49.92% { transform: translate(16px, 140px); opacity: 1; }
  60.06% { transform: translate(278px, 140px); opacity: 1; }
  61.26% { transform: translate(16px, 158px); opacity: 1; }
  70% { transform: translate(242px, 158px); opacity: 1; }
  76% { transform: translate(252px, 154px); opacity: 0; }
  100% { transform: translate(252px, 154px); opacity: 0; }
}
.notes-opening-tip {
  animation: notes-opening-tip 0.42s ease-in-out infinite alternate;
}
@keyframes notes-opening-tip {
  from { transform: rotate(-4deg); }
  to { transform: rotate(4deg); }
}
</style>
