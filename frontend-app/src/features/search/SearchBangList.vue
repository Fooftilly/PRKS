<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { t } from '../../i18n'
import type { BangList } from './use-bang-list'

const props = defineProps<{ bangs: BangList }>()
const { id, open, active, choices, optionId, choose } = props.bangs

const listEl = ref<HTMLElement | null>(null)
watch(active, async () => {
  await nextTick()
  listEl.value?.children[active.value]?.scrollIntoView({ block: 'nearest' })
})
</script>

<template>
  <span v-show="open" class="search-bangs combobox-results">
    <span class="search-bangs__heading">{{ t('search.bang.list') }}</span>
    <span :id="id" ref="listEl" class="search-bangs__list" role="listbox" :aria-label="t('search.bang.list')">
      <span
        v-for="(bang, at) in choices"
        :id="optionId(at)"
        :key="bang.kind"
        class="search-bangs__option"
        role="option"
        :aria-selected="at === active"
        @mousedown.prevent
        @click.prevent="choose(bang)"
      >
        <span class="search-bangs__names">{{ bang.names.map((name) => `!${name}`).join(' ') }}</span>
        <span>{{ t(bang.about) }}</span>
      </span>
    </span>
    <span class="search-bangs__keys">{{ t('search.bang.keys') }}</span>
  </span>
</template>

<style scoped>
.search-bangs { max-height: none; }
.search-bangs__heading,
.search-bangs__keys {
  display: block;
  padding: var(--space-xs) var(--space-md);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.search-bangs__keys { border-top: 1px solid var(--border); }
.search-bangs__list { display: block; max-height: min(24rem, 50vh); overflow-y: auto; }
.search-bangs__option {
  display: grid;
  grid-template-columns: 9rem minmax(0, 1fr);
  gap: var(--space-sm);
  align-items: center;
  min-height: 2.25rem;
  padding: var(--space-xs) var(--space-md);
  cursor: pointer;
}
.search-bangs__option:hover { background: var(--surface-muted); }
.search-bangs__option[aria-selected="true"] { background: var(--surface-selected); }
.search-bangs__names { color: var(--accent-text); font-family: var(--font-family-mono); }
@container search-view (max-width: 35rem) {
  .search-bangs__option { grid-template-columns: 7.5rem minmax(0, 1fr); }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .search-bangs__option { min-height: 44px; }
}
</style>
