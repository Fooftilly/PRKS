<script setup lang="ts">
/** On the page of a file added although the Library had one like it: the offer to merge the two (#2245). */
import { computed } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import I18nText from '../../i18n/I18nText'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import type { AlikeWork } from '../../api/works-alike'
import { alikeOfAdded, forgetAlike } from './added'
import { alikeFacts } from './facts'

const props = defineProps<{ workId: string; title: string }>()
const works = computed(() => (readOnly.value ? [] : alikeOfAdded(props.workId)))

function merge(target: AlikeWork, event: MouseEvent): void {
  const { workId, title } = props
  const ctx = window.prksGetFocusedTabContext?.() as { tabId?: string, generation: number } | null | undefined
  const generation = ctx?.generation ?? 0
  window.prksOpenWorkMerge?.({ id: workId, title }, {
    target: { id: target.id, title: target.title },
    returnFocus: event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
    opener: {
      ...(ctx?.tabId ? { tabId: ctx.tabId } : {}),
      owns: () => window.prksTabContextOwnsEntityRoute?.(ctx, generation, 'work', workId, 'work') !== false,
    },
  })
}
</script>

<template>
  <ul v-if="works.length" class="added-anyway" data-prks-added-anyway>
    <li v-for="work in works" :key="work.id">
      <span class="added-anyway__text">
        <I18nText :keypath="work.match === 'similar' ? 'alike.addedSimilar' : 'alike.added'">
          <template #work><a :href="`#/works/${encodeURIComponent(work.id)}`">{{ work.title || work.id }}</a></template>
        </I18nText>{{ alikeFacts(work) }}
      </span>
      <PrksButton
        size="sm" :aria-label="t('alike.mergeIntoWork', { work: work.title || work.id })" :data-alike-merge="work.id"
        @click="merge(work, $event)"
      >{{ t('alike.mergeInto') }}</PrksButton>
      <PrksButton
        v-if="work === works[0]" size="sm" variant="ghost" icon="x" :compact-label="t('alike.dismiss')"
        data-alike-dismiss @click="forgetAlike(workId)"
      />
    </li>
  </ul>
</template>

<style scoped>
.added-anyway {
  flex: none;
  margin: 0;
  padding: var(--space-xs) var(--space-md);
  background: var(--warning-soft);
  color: var(--text-warning);
  font-size: var(--text-sm);
  list-style: none;
}
.added-anyway li {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.added-anyway li + li { margin-top: var(--space-xs); }
.added-anyway__text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.added-anyway a { color: inherit; text-decoration: underline; }
</style>
