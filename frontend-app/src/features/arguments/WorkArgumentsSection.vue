<script setup lang="ts">
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import { t } from '../../i18n'
import type { ArgumentIndexItem } from './types'
import { useWorkArguments } from './work-arguments'

/** The Arguments and Stances that have the Work as a source, in the Work panel. */
const props = defineProps<{ workId: string }>()

const items = useWorkArguments(() => props.workId)

function meta(item: ArgumentIndexItem): string[] {
  const targets = item.targets.map(({ name, verdict_label: verdict }) =>
    verdict && name ? t('arguments.work.target', { verdict, name }) : verdict || name)
  const pages = item.sources
    .filter((source) => source.work_id === props.workId && source.pages)
    .map((source) => t('arguments.detail.pagesShort', { pages: source.pages }))
  return [...targets, ...pages]
}
</script>

<template>
  <div class="doc-meta-card" aria-labelledby="prks-work-arguments-h" role="group" data-prks-work-arguments>
    <div class="card-heading-row card-heading-row--wrap">
      <h3 id="prks-work-arguments-h">{{ t('arguments.work.title') }}</h3>
      <span v-if="items?.length" class="research-entity__section-count">{{ items.length }}</span>
    </div>
    <p v-if="items === null" class="meta-row">{{ t('common.offline.listNotCached') }}</p>
    <p v-else-if="items && !items.length" class="meta-row">{{ t('arguments.work.none') }}</p>
    <div v-else-if="items">
      <PrksResearchRow
        v-for="item in items"
        :key="item.id"
        :href="`#/arguments/${encodeURIComponent(item.id)}`"
        :title="item.name"
        :kind="t(item.kind === 'stance' ? 'arguments.kind.stance' : 'arguments.kind.argument')"
        :meta="meta(item)"
      />
    </div>
  </div>
</template>
