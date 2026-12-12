<script setup lang="ts">
import { t } from '../../i18n'
import { computed } from 'vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import { matchedConceptAlias } from './match'
import type { ConceptIndexItem } from './types'

const props = defineProps<{
  query?: string
  item: ConceptIndexItem
  iconHtml?: string
}>()

const href = computed(() => `#/concepts/${encodeURIComponent(props.item.id)}`)

const aliasLabel = computed(() => {
  const alias = matchedConceptAlias(props.item, props.query ?? '')
  return alias ? t('aliases.matchedAlias', { alias }) : ''
})

const parentLabel = computed(() => {
  const names = props.item.parents.map((p) => p.name || p.id).filter(Boolean)
  return names.length ? t('concepts.row.parent', { names: names.join(', ') }) : t('concepts.row.topLevel')
})

const subsLabel = computed(() => {
  return t('concepts.row.subconcepts', { count: props.item.subconcept_count })
})

const notesLabel = computed(() => {
  return t('concepts.row.mentions', { count: props.item.mention_count })
})
</script>

<template>
  <PrksResearchRow
    :href="href"
    :title="item.name || t('common.kind.concept')"
    :icon-html="iconHtml"
    :meta="[aliasLabel, parentLabel, item.subconcept_count ? subsLabel : '', item.mention_count ? notesLabel : ''].filter(Boolean)"
  />
</template>
