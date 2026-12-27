<script setup lang="ts">
import { computed } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import type { LinkTargetType, ProjectReference } from '../../api/projects'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { useConnected } from '../../components/use-connected'
import {
  effectiveProjectReferences,
  projectOperations,
  PROJECTS_READ_META,
  readProjectReferences,
  watchProjects,
} from './records'
import { projectHref } from '../../routing/route-model'
import { linkRoleLabel, projectStateLabel, questionKindLabel } from './view'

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

const groups = computed(() => {
  const projects = new Map<string, ProjectReference[]>()
  for (const row of references.value) {
    const group = projects.get(row.project_id)
    if (group) group.push(row)
    else projects.set(row.project_id, [row])
  }
  return Array.from(projects.values(), rows => ({ project: rows[0], rows }))
})
</script>

<template>
  <component
    :is="variant === 'card' ? 'div' : 'section'"
    v-if="groups.length"
    :class="variant === 'card' ? 'doc-meta-card' : 'research-entity__section'"
    :aria-labelledby="headingId"
    data-prks-project-references
  >
    <div v-if="variant === 'card'" class="card-heading-row card-heading-row--wrap">
      <h2 :id="headingId">{{ t('projects.references.title') }}</h2>
    </div>
    <PrksResearchSectionHead v-else :title="t('projects.references.title')" :heading-id="headingId" :count="groups.length" />
    <div class="references">
      <div v-for="{ project, rows } in groups" :key="project.project_id" class="reference-group">
        <a class="reference-project" :href="projectHref(project.project_id)">
          <PrksIcon name="telescope" size="nav" />
          <strong>{{ project.project_title }}</strong>
          <span>{{ projectStateLabel(project.project_state) }}</span>
        </a>
        <a
          v-for="row in rows"
          :key="row.link_id"
          class="reference-link"
          :href="projectHref(row.project_id, { kind: 'link', id: row.link_id })"
          data-prks-role="project-reference"
        >
          <PrksIcon :name="row.question_kind === 'open_problem' ? 'flag' : row.question_id ? 'circle-help' : 'link'" size="nav" />
          <span class="reference-text">
            <span class="prks-sr-only">{{ project.project_title }} · </span>
            <span>
              <span v-if="row.question_kind" class="prks-sr-only">{{ questionKindLabel(row.question_kind) }} · </span>
              {{ row.question_statement || t('projects.detail.links') }}
            </span>
            <span v-if="row.question_id || row.role !== 'related'" class="reference-role">{{ linkRoleLabel(row.role) }}</span>
          </span>
          <PrksIcon name="chevron-right" size="nav" />
        </a>
      </div>
    </div>
  </component>
</template>

<style scoped>
.references { container: references / inline-size; }
.reference-group + .reference-group { margin-top: var(--space-sm); }
.reference-project,
.reference-link {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: var(--space-sm);
  align-items: center;
  min-height: var(--control-height-lg);
  padding: var(--space-xs) var(--space-sm);
  color: var(--text-primary);
  font-size: var(--text-md);
  line-height: 1.4;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.reference-project { background: var(--surface-muted); }
.reference-project > span:last-child,
.reference-role {
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.reference-link + .reference-link { border-top: 1px solid var(--border); }
.reference-link :deep(svg), .reference-project :deep(svg) { color: var(--accent-text); }
.reference-text { display: grid; gap: var(--space-xs); }
@container references (min-width: 26rem) {
  .reference-text { grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-sm); align-items: center; }
}
.references a:is(:hover, :focus-visible) {
  color: var(--accent-text);
  background: var(--accent-soft);
}
.references a:focus-visible { outline-offset: -2px; }
@media (max-width: 900px), (any-pointer: coarse) {
  .reference-project, .reference-link { min-height: 44px; }
}
</style>
