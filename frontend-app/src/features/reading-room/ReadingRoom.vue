<script setup lang="ts">
/**
 * The picture beside the form on the pages before a Library is open. It is
 * decoration: hidden from assistive technology, and after the form in the page.
 */
import { useEventListener } from '@vueuse/core'
import { nextTick, ref } from 'vue'
import { t } from '../../i18n'
import { animationsReduced, chooseAnimations } from '../../motion'
import { books } from './books'
import { pageTurn, stillPages } from './page-turn'

const stopped = ref(false)
const answer = ref<HTMLElement | null>(null)
const keyboardOpen = ref(false)

function stop(): void {
  chooseAnimations('reduced')
  stopped.value = true
  void nextTick(() => answer.value?.focus({ preventScroll: true }))
}

/** In pixels. A bar of the browser is lower than this, and an on-screen keyboard is higher. */
const LOWEST_KEYBOARD = 100
function measure(): void {
  const view = window.visualViewport
  keyboardOpen.value = !!view && view.height * view.scale < window.innerHeight - LOWEST_KEYBOARD
}
if (window.visualViewport) useEventListener(window.visualViewport, 'resize', measure)
measure()
</script>

<template>
  <div class="prks-reading-room" :class="{ 'is-still': animationsReduced, 'is-covered': keyboardOpen }">
    <svg class="prks-reading-room__picture" viewBox="0 0 502 310" aria-hidden="true" focusable="false">
      <g v-for="book in books" :key="`${book.x}-${book.y}`" :class="{ 'room-slides': book.look === 'slides', 'room-accent': book.look === 'accent' || book.look === 'slides' }">
        <rect :x="book.x" :y="book.y" :width="book.width" :height="book.height" :class="book.look === 'tinted' ? 'room-tint' : 'room-paper'" />
        <path :d="`M${book.x + 3.5} ${book.y + 9}h${book.width - 7}`" stroke-width="1.5" />
      </g>
      <path d="M14 96h474M14 103h474M14 186h474M14 193h474M14 14v282M488 14v282" />
      <path class="room-light" d="M352 218L306 296H438L402 218Z" />
      <path d="M4 296h494M4 304h494M434 296v-6h40v6M454 290V208q0-10-10-10h-67" />
      <path class="room-paper" d="M364 198h26l12 20h-50z" />
      <path d="M322 292h100M342 292l-6 4M402 292l6 4" />
      <path class="room-cover" d="M323 225h98v66h-98z" />
      <path class="room-paper" :d="stillPages.left" />
      <path class="room-paper" :d="stillPages.right" />
      <path class="room-text" :d="stillPages.leftText + stillPages.rightText" />
      <!-- An SVG animation does not follow the style sheet, so a still book has no turning leaf. -->
      <g v-if="!animationsReduced" class="room-turn">
        <path class="room-paper" :d="stillPages.right">
          <animate attributeName="d" dur="5.2s" begin="1.2s" repeatCount="indefinite" :keyTimes="pageTurn.keyTimes" :values="pageTurn.outline" />
        </path>
        <path class="room-text" :d="stillPages.rightText">
          <animate attributeName="d" dur="5.2s" begin="1.2s" repeatCount="indefinite" :keyTimes="pageTurn.keyTimes" :values="pageTurn.front" />
          <animate attributeName="opacity" dur="5.2s" begin="1.2s" repeatCount="indefinite" calcMode="discrete" :keyTimes="pageTurn.sides" values="1;0;0" />
        </path>
        <path class="room-text" opacity="0">
          <animate attributeName="d" dur="5.2s" begin="1.2s" repeatCount="indefinite" :keyTimes="pageTurn.keyTimes" :values="pageTurn.back" />
          <animate attributeName="opacity" dur="5.2s" begin="1.2s" repeatCount="indefinite" calcMode="discrete" :keyTimes="pageTurn.sides" values="0;1;1" />
        </path>
      </g>
      <path d="M372 228v60" />
      <path class="room-paper" d="M92 270h34v18a8 8 0 0 1-8 8h-18a8 8 0 0 1-8-8zM126 274h6a7 7 0 0 1 0 14h-6" />
      <g class="room-steam"><path d="M101 262q-5-7 0-13t0-13" /><path d="M109 262q-5-7 0-13t0-13" /><path d="M117 262q-5-7 0-13t0-13" /></g>
      <path class="room-paper" d="M176 296v-9h70v9M182 287v-9h58v9M188 278v-8h50v8" />
      <path class="room-accent" d="M196 282.5h20" />
    </svg>
    <p class="prks-reading-room__note">
      <button v-if="!animationsReduced" type="button" class="prks-reading-room__stop" @click="stop">{{ t('components.pictureState.stop') }}</button>
      <span v-else-if="stopped" ref="answer" tabindex="-1">{{ t('components.pictureState.stopped') }}</span>
    </p>
  </div>
</template>

<style scoped>
.prks-reading-room {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-xs);
  width: 100%;
  height: 100%;
}
.prks-reading-room__picture {
  flex: 1 1 0;
  width: 100%;
  min-height: 0;
  fill: none;
  stroke: var(--text-secondary);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.room-paper {
  fill: var(--surface);
}
.room-tint {
  fill: var(--surface-inset);
}
.room-accent {
  stroke: var(--accent);
}
.room-cover {
  fill: color-mix(in srgb, var(--accent) 16%, transparent);
  stroke: var(--accent);
}
.room-text {
  stroke: var(--border-strong);
  stroke-width: 1.6;
}
.room-light {
  fill: color-mix(in srgb, var(--warning) 26%, transparent);
  stroke: none;
  animation: room-light 5.2s ease-in-out infinite;
}
.room-slides {
  animation: room-slide 10.4s ease-in-out infinite;
}
.room-steam {
  stroke: var(--border-strong);
}
.room-steam > path {
  animation: room-steam 5.2s linear infinite;
}
.room-steam > path:nth-child(2) {
  animation-delay: -1.73s;
}
.room-steam > path:nth-child(3) {
  animation-delay: -3.47s;
}
.is-still :is(.room-light, .room-slides, .room-steam > path) {
  animation: none;
}
@keyframes room-slide {
  0%, 30%, 78%, 100% { transform: none; }
  46%, 62% { transform: translateY(-12px); }
}
@keyframes room-steam {
  0% { opacity: 0; transform: translateY(7px); }
  35%, 60% { opacity: 1; }
  100% { opacity: 0; transform: translateY(-10px); }
}
@keyframes room-light {
  0%, 100% { opacity: 1; }
  50% { opacity: .78; }
}
.prks-reading-room__note {
  display: flex;
  align-items: center;
  min-height: 1.75rem;
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.prks-reading-room__stop {
  padding: var(--space-xs);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.prks-reading-room__stop:hover {
  color: var(--text-primary);
}
.prks-reading-room__note > :focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-reading-room__note {
    min-height: 44px;
  }
  .prks-reading-room__stop {
    min-height: 44px;
  }
}
</style>
