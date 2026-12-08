<script setup lang="ts">
import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import type { LinkTargetType, ProjectReference } from '../../api/projects'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { useConnected } from './connected'
import {
  effectiveProjectReferences,
  projectOperations,
  PROJECTS_READ_META,
  readProjectReferences,
  watchProjects,
} from './records'
import { linkRoleLabel, projectHref, projectStateLabel, questionKindLabel } from './view'

/**
 * "In Research Projects" on a record page: the Projects that link to the
 * record, with this device's pending links. Without a connection it shows the
 * copy this device read last, and nothing when it has none.
 */
const props = defineProps<{
  targetType: LinkTargetType
  targetId: string
  /** `card` fits the Work panel's cards. */
  variant?: 'section' | 'card'
}>()

const client = prksQueryClient()
const queryKey = computed(() => prksQueryKeys.projects.references(`${props.targetType}:${props.targetId}`))

// A reconnect reads again: a read sent before the disconnect is cancelled so its answer cannot paint.
useConnected(() => void readAgain())

async function readAgain(): Promise<void> {
  await client.cancelQueries({ queryKey: queryKey.value, exact: true })
  await query.refetch()
}

watchProjects()

const query = useQuery(
  {
    queryKey,
    queryFn: ({ signal }) => readProjectReferences(props.targetType, props.targetId, signal),
    enabled: computed(() => !!props.targetId),
    retry: false,
    meta: PROJECTS_READ_META,
  },
  client,
)

const pending = projectOperations()
const references = computed<ProjectReference[]>(() =>
  effectiveProjectReferences(
    query.isError.value ? [] : (query.data.value ?? []),
    props.targetType,
    props.targetId,
    pending.value,
    client,
  ),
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
