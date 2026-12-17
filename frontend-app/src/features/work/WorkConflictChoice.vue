<script setup lang="ts">
import { computed } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import type { WorkMetadataConflict } from './metadata-session'

const props = defineProps<{ conflict: WorkMetadataConflict }>()
const emit = defineEmits<{ resolve: [apply: boolean] }>()

const heading = computed(() => props.conflict.comparison
  ? t('sync.metadataEditor.comparison', { field: props.conflict.comparison.field })
  : props.conflict.text)

// Emphasize the changed span, including individual segments of an identifier.
// Keep separators and whitespace so copying the text gives the original value.
function difference(value: string, other: string) {
  if (!value) return null
  const split = /([\s./?&=#:-]+)/u
  const parts = value.split(split)
  const peer = other.split(split)
  let first = 0
  let end = parts.length
  let peerEnd = peer.length
  while (first < end && parts[first] === peer[first]) first++
  while (end > first && peerEnd > first && parts[end - 1] === peer[peerEnd - 1]) {
    end--
    peerEnd--
  }
  return {
    prefix: parts.slice(0, first).join(''),
    change: parts.slice(first, end).join(''),
    suffix: parts.slice(end).join(''),
  }
}

// The sync owner controls which choices are safe. Never infer an action from
// display text or turn a discard-only error into a two-way decision.
const sides = computed(() => {
  const { comparison, actions } = props.conflict
  if (!comparison) return []
  return actions.map(action => ({
    action,
    label: action.apply ? t('sync.metadataEditor.deviceLabel') : t('sync.metadataEditor.serverLabel'),
    value: action.apply
      ? difference(comparison.local, comparison.server)
      : difference(comparison.server, comparison.local),
    size: action.apply ? comparison.localSize : comparison.serverSize,
  })).sort((a, b) => Number(b.action.apply) - Number(a.action.apply))
})
</script>

<template>
  <div class="work-decision" data-work-decision tabindex="-1" role="group" :aria-label="heading">
    <div class="work-decision__heading">{{ heading }}</div>
    <div v-if="sides.length" class="work-decision__sides">
      <div
        v-for="side in sides"
        :key="side.label"
        class="work-side"
        :class="{ 'work-side--device': side.action.apply }"
        role="group"
        :aria-label="side.label"
      >
        <div class="work-side__label">
          <PrksIcon :name="side.action.apply ? 'monitor' : 'cloud'" size="sm" />
          {{ side.label }}
        </div>
        <div v-if="side.size || conflict.group === 'source'" class="work-side__size">
          {{ t('sync.metadataEditor.previewLabel') }}<template v-if="side.size"> · {{ side.size }}</template>
        </div>
        <bdi v-if="side.value" class="work-side__value">{{ side.value.prefix }}<strong v-if="side.value.change">{{ side.value.change }}</strong>{{ side.value.suffix }}</bdi>
        <em v-else>{{ t('sync.metadataEditor.emptyValue') }}</em>
        <PrksButton size="sm" @click="emit('resolve', side.action.apply)">{{ side.action.label }}</PrksButton>
      </div>
    </div>
    <template v-else>
      <PrksButton
        v-for="action in conflict.actions"
        :key="action.label"
        size="sm"
        @click="emit('resolve', action.apply)"
      >{{ action.label }}</PrksButton>
    </template>
  </div>
</template>

<style scoped>
.work-decision {
  container-type: inline-size;
  margin-block-start: var(--space-sm);
  overflow-wrap: anywhere;
  color: var(--text-primary);
}
.work-decision:focus {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.work-decision__heading {
  margin-block-end: var(--space-xs);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.work-decision__sides {
  display: grid;
  gap: var(--space-xs);
  grid-template-columns: minmax(0, 1fr);
}
@container (min-width: 18rem) {
  .work-decision__sides { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.work-side {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  padding: var(--space-sm);
  background: var(--success-soft);
  border-inline-start: 2px solid var(--success);
}
.work-side--device {
  background: var(--accent-soft);
  border-color: var(--accent);
}
.work-side__label {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  font-weight: var(--weight-semibold);
  color: var(--text-success);
}
.work-side--device .work-side__label { color: var(--accent-text); }
.work-side__size { color: var(--text-secondary); }
.work-side__value {
  font-size: var(--text-sm);
  white-space: pre-wrap;
}
.work-side__value strong { font-weight: var(--weight-semibold); }
.work-decision .prks-btn {
  margin-block-start: auto;
  white-space: normal;
  height: auto;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .work-decision .prks-btn { min-height: 44px; }
}
</style>
