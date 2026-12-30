<script setup lang="ts">
/** Names the files the Library has already, under the field that shows it (#2245). It never blocks the form. */
import type { AlikeWork } from '../../api/works-alike'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import I18nText from '../../i18n/I18nText'
import { t } from '../../i18n'
import { alikeFacts } from './facts'

const NOTICE = { file: 'alike.file', same: 'alike.same', similar: 'alike.similar' } as const satisfies Record<AlikeWork['match'], string>

defineProps<{ works: readonly AlikeWork[] }>()
</script>

<template>
  <div role="status" data-prks-alike :class="{ 'prks-alike-idle': !works.length }">
    <PrksInlineMessage v-if="works.length" tone="warning" class="prks-alike">
      <span v-for="work in works" :key="work.id" class="prks-alike__work" :data-alike-match="work.match">
        <I18nText :keypath="NOTICE[work.match]">
          <template #work><strong>{{ work.title || work.id }}</strong></template>
        </I18nText>{{ alikeFacts(work) }}
        <!-- A new browser tab, so that the form and what is typed in it stay. -->
        <a :href="`#/works/${encodeURIComponent(work.id)}`" target="_blank" rel="noopener" :aria-label="t('alike.openNewTab', { work: work.title || work.id })">{{ t('alike.open') }}</a>
      </span>
    </PrksInlineMessage>
  </div>
</template>

<style scoped>
/* The empty status region takes no cell of a grid. */
.prks-alike-idle { position: absolute; }
.prks-alike {
  margin: var(--space-xs) 0 0;
  padding: var(--space-sm);
  background: var(--warning-soft);
  overflow-wrap: anywhere;
}
.prks-alike__work { display: block; }
.prks-alike__work + .prks-alike__work { margin-top: var(--space-xs); }
.prks-alike a { color: inherit; text-decoration: underline; }
</style>
