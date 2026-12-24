<script setup lang="ts">
import { inject } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import { projectFindKey } from './find'

defineProps<{ kind: 'overview' | 'question' | 'link'; id: string }>()
const find = inject(projectFindKey, null)
</script>

<template>
  <div
    v-if="find && find.current.value?.key === kind + ':' + id"
    data-project-match
    role="group"
    tabindex="-1"
    :aria-label="find.current.value.title"
    @keydown.esc.stop.prevent="find.close"
  >
    <PrksIconButton variant="ghost" :label="t('projects.find.back')" :title="t('projects.find.back')" @click="find.back">
      <PrksIcon name="search" size="nav" />
    </PrksIconButton>
    <span>{{ find.position.value }}</span>
    <template v-if="find.multiple.value">
      <PrksIconButton variant="ghost" :label="t('projects.find.previous')" :title="t('projects.find.previous')" @click="find.step(-1)">
        <PrksIcon name="arrow-up" size="nav" />
      </PrksIconButton>
      <PrksIconButton variant="ghost" :label="t('projects.find.next')" :title="t('projects.find.next')" @click="find.step(1)">
        <PrksIcon name="arrow-down" size="nav" />
      </PrksIconButton>
    </template>
    <PrksIconButton variant="ghost" data-find-close :label="t('common.action.close')" @click="find.close">
      <PrksIcon name="x" size="nav" />
    </PrksIconButton>
  </div>
</template>

<style scoped>
[data-project-match] {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  background: var(--accent-soft);
  color: var(--accent-text);
  margin-bottom: var(--space-sm);
  outline-offset: -2px;
  scroll-margin-top: 7rem;
  font-size: var(--text-sm);
}
[data-project-match] > span { flex: 1; padding-inline: var(--space-xs); }
@media (max-width: 900px), (any-pointer: coarse) {
  [data-project-match] :deep(button) { width: 44px; height: 44px; }
}
</style>
