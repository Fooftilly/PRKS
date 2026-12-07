<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import { listProjectReferences, type LinkTargetType, type ProjectReference } from '../../api/projects'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { watchLinkTargets } from './records'
import { linkRoleLabel, projectHref, projectStateLabel, questionKindLabel } from './view'

/**
 * "In Research Projects" on a record page. Projects need a connection, so
 * the section stays hidden while the read fails, for example offline.
 */
const props = defineProps<{
  targetType: LinkTargetType
  targetId: string
  /** `card` fits the Work panel's cards. */
  variant?: 'section' | 'card'
}>()

// Projects need a connection: offline the section neither asks nor shows.
const online = ref((window.prksOfflineRuntimeState?.() ?? 'online') === 'online')
let stopConnectivity: (() => void) | null = null
onMounted(() => {
  const subscribe = window.prksOfflineRuntimeSubscribe
  if (typeof subscribe === 'function') stopConnectivity = subscribe((state) => (online.value = state === 'online'))
})
onBeforeUnmount(() => {
  stopConnectivity?.()
  stopConnectivity = null
})

watchLinkTargets()

const query = useQuery(
  {
    queryKey: computed(() => prksQueryKeys.projects.references(`${props.targetType}:${props.targetId}`)),
    queryFn: ({ signal }) => listProjectReferences(props.targetType, props.targetId, signal),
    enabled: computed(() => online.value && !!props.targetId),
    retry: false,
  },
  prksQueryClient(),
)

// A cached copy stays hidden offline or after a failed read: a write may have removed its links.
const references = computed<ProjectReference[]>(() =>
  online.value && !query.isError.value ? (query.data.value ?? []) : [],
)
const headingId = computed(() => `prks-project-refs-${props.targetType}-h`)

function meta(reference: ProjectReference): string[] {
  const parts = [projectStateLabel(reference.project_state)]
  if (reference.question_statement && reference.question_kind) {
    parts.push(`${questionKindLabel(reference.question_kind)}: ${reference.question_statement}`)
  }
  if (reference.role !== 'related') parts.push(linkRoleLabel(reference.role))
  return parts
}
</script>

<template>
  <div v-if="references.length && variant === 'card'" class="doc-meta-card" data-prks-project-references>
    <div class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('projects.references.title') }}</h3>
    </div>
    <div class="list-view prks-research-index" role="group" :aria-labelledby="headingId">
      <PrksResearchRow
        v-for="reference in references"
        :key="reference.link_id"
        :href="projectHref(reference.project_id)"
        :title="reference.project_title"
        :meta="meta(reference)"
        data-prks-role="project-reference"
      />
    </div>
  </div>
  <section
    v-else-if="references.length"
    class="research-entity__section"
    :aria-labelledby="headingId"
    data-prks-project-references
  >
    <PrksResearchSectionHead :title="t('projects.references.title')" :heading-id="headingId" :count="references.length" />
    <div class="list-view prks-research-index">
      <PrksResearchRow
        v-for="reference in references"
        :key="reference.link_id"
        :href="projectHref(reference.project_id)"
        :title="reference.project_title"
        :meta="meta(reference)"
        data-prks-role="project-reference"
      />
    </div>
  </section>
</template>
