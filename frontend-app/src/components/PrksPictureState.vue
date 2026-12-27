<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { t } from '../i18n'
import { animationsReduced, chooseAnimations, stopButtonShown } from '../motion'
import PrksPicture from './PrksPicture.vue'

/** A state that fills the page area: picture, heading, one sentence and up to two actions. */
withDefaults(defineProps<{
  picture: InstanceType<typeof PrksPicture>['$props']['name']
  heading: string
  message?: string
  /** `h1` when this is the whole page, `h2` below a page title. */
  level?: 'h1' | 'h2'
  joined?: boolean
}>(), { level: 'h2', message: undefined })

const title = ref<HTMLElement | null>(null)

function stopAnimations(): void {
  chooseAnimations('reduced')
  void nextTick(() => title.value?.focus({ preventScroll: true }))
}
</script>

<template>
  <div class="prks-picture-state">
    <div class="prks-picture-state__body">
      <PrksPicture class="prks-picture-state__picture" :name="picture" :joined="joined" />
      <div role="status">
        <component :is="level" ref="title" :class="['prks-picture-state__title', { 'prks-page-title': level === 'h1' }]" tabindex="-1">{{ heading }}</component>
        <p v-if="message" class="prks-picture-state__message">{{ message }}</p>
      </div>
      <div v-if="$slots.default" class="prks-picture-state__actions"><slot /></div>
      <p class="prks-picture-state__note">
        <slot name="note" />
        <button v-if="!animationsReduced && !joined && stopButtonShown()" type="button" class="prks-picture-state__stop" @click="stopAnimations">
          {{ t('components.pictureState.stop') }}
        </button>
      </p>
    </div>
  </div>
</template>

<style scoped>
.prks-picture-state {
  container-type: inline-size;
  grid-column: 1 / -1;
}
.prks-picture-state__body {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-lg);
  max-width: 34rem;
  margin-inline: auto;
  padding-block: clamp(var(--space-xl), 9vh, 6rem) var(--space-2xl);
  text-align: center;
}
.prks-picture-state__title {
  width: fit-content;
  margin: 0 auto;
  color: var(--text-primary);
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  line-height: var(--line-compact);
  overflow-wrap: anywhere;
}
.prks-picture-state__title:focus {
  outline: none;
}
.prks-picture-state__title:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
.prks-picture-state__message {
  margin: var(--space-sm) 0 0;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
.prks-picture-state__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-sm);
}
.prks-picture-state__note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--space-xs) var(--space-md);
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.prks-picture-state__note:empty {
  display: none;
}
.prks-picture-state__stop {
  padding: var(--space-xs);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.prks-picture-state__stop:hover {
  color: var(--text-primary);
}
.prks-picture-state__stop:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
@container (max-width: 17rem) {
  .prks-picture-state__picture,
  .prks-picture-state__stop {
    display: none;
  }
}
@media (max-height: 420px) {
  .prks-picture-state__picture,
  .prks-picture-state__stop {
    display: none;
  }
  .prks-picture-state__body {
    padding-block: var(--space-md);
  }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-picture-state__actions > :deep(*),
  .prks-picture-state__stop {
    min-height: 44px;
  }
}
</style>
