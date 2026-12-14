<script setup lang="ts">
import { t } from '../../i18n'
import { computed } from 'vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import { argumentMatch } from './match'
import type { ArgumentIndexItem } from './types'

const props = defineProps<{
  query?: string
  item: ArgumentIndexItem
  iconHtml?: string
}>()

const href = computed(() => `#/arguments/${encodeURIComponent(props.item.id)}`)
const kindLabel = computed(() => t(props.item.kind === 'stance' ? 'arguments.kind.stance' : 'arguments.kind.argument'))
const meta = computed(() => {
  const responses = props.item.response_count
  const targets = props.item.targets.length
  const sources = props.item.sources.length
  const parts: string[] = []
  const match = argumentMatch(props.item, props.query ?? '')
  if (match) parts.push(match)
  if (responses) parts.push(t('arguments.index.responses', { count: responses }))
  if (targets) parts.push(t('arguments.index.targets', { count: targets }))
  if (sources) parts.push(t('arguments.index.sources', { count: sources }))
  return parts
})
</script>

<template>
  <PrksResearchRow
    :href="href"
    :title="item.name || item.id"
    :kind="kindLabel"
    :icon-html="iconHtml"
    :meta="meta"
  />
</template>
