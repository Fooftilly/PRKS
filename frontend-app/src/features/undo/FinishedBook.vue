<script setup lang="ts">
/** A book drops into its place on the shelf, once. At rest it stands there with a check mark. */
import { ref, watch } from 'vue'
import { animationsReduced } from '../../motion'

/** Stays when animations come back: the book drops once for each time the user finishes a file. */
const still = ref(animationsReduced.value)
watch(animationsReduced, (reduced) => { still.value ||= reduced }, { flush: 'sync' })
</script>

<template>
  <svg class="finished-book" :class="{ 'is-still': still }" viewBox="0 0 200 104" width="125" height="65" aria-hidden="true" focusable="false">
    <path d="M6 92h188M6 98h188" />
    <path d="M14 40h15v52H14zM30 30h18v62H30zM49 46h13v46H49zM63 34h16v58H63z" />
    <path class="finished-book__faint" d="M18 49h7M34 39h10M53 55h5M67 43h8" />
    <path class="finished-book__faint" stroke-dasharray="3 5" d="M106 38h16v54h-16zM123 32h13v60h-13zM137 44h19v48h-19z" />
    <g class="finished-book__new">
      <path d="M82 30h20v62H82z" />
      <path d="M87 40h10M87 46h10" />
    </g>
    <path class="finished-book__check" pathLength="100" d="M84 12l6 7 11-13" />
  </svg>
</template>

<style scoped>
.finished-book {
  flex: none;
  overflow: visible;
  fill: none;
  stroke: var(--text-secondary);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.finished-book__faint { stroke: var(--border-strong); }
.finished-book__new { animation: finished-drop 1.3s cubic-bezier(0.3, 0.1, 0.3, 1) both; }
.finished-book__new path:first-child { fill: var(--success); stroke: var(--success); }
.finished-book__new path:last-child { stroke: var(--surface); }
.finished-book__check {
  stroke: var(--success);
  stroke-width: 3.5;
  stroke-dasharray: 100;
  animation: finished-check 0.4s 1.2s ease-out both;
}
.is-still :is(.finished-book__new, .finished-book__check) { animation: none; }
@keyframes finished-drop {
  0% { transform: translateY(-44px); opacity: 0; }
  25% { opacity: 1; }
  75% { transform: none; }
  85% { transform: translateY(-4px); }
  100% { transform: none; }
}
@keyframes finished-check { from { stroke-dashoffset: 100; } }
</style>
