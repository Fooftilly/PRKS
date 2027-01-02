<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import { newDomId } from '../../components/dom-id'
import NoteExport from '../note-export/NoteExport.vue'
import PinButton from '../pins/PinButton.vue'
import { projectDocument } from './document'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksRelSummary from '../../components/PrksRelSummary.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { useFocusHold } from '../../components/focusHold'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import PrksState from '../../components/PrksState.vue'
import { editStatusText, type EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import type { ProjectDestination } from '../../routing/route-model'
import type { ProjectDetail, QuestionKind } from '../../api/projects'
import ProjectMatchBar from './ProjectMatchBar.vue'
import { projectEditing, projectEditingKey, type EditedRecord } from './editing'
import { highlightsRecordKey } from '../highlights/session'
import { LinkedText } from '../passages/linked-text'
import type { ProjectIntents } from './intents'
import { findInProject, projectFindKey } from './find'
import ProjectFinder from './ProjectFinder.vue'
import ProjectLinkItem from './ProjectLinkItem.vue'
import { useConnected } from '../../components/use-connected'
import ProjectOverviewEditor from './ProjectOverviewEditor.vue'
import { openAnnotatedBibliography } from '../annotated-bibliography/opening'
import type { QuestionNode } from './view'
import ProjectQuestionNode from './ProjectQuestionNode.vue'
import ProjectRecoveredDrafts from './ProjectRecoveredDrafts.vue'
import ProjectRefusedChanges from './ProjectRefusedChanges.vue'
import ProjectStrandedDrafts from './ProjectStrandedDrafts.vue'
import { useProjectDetail } from './records'
import { matchesProjectLink, projectBibliographyParts, projectEditorDomId, projectLinkGroups, projectStateLabel, questionForest, questionTreeSize, targetTypeLabel } from './view'
import PeopleTimeline from '../timeline/PeopleTimeline.vue'
import ViewSwitch from '../timeline/ViewSwitch.vue'
import OnMapsSection from '../pictures/OnMapsSection.vue'
import { openLook } from '../looks/look-request'
import { lookChanges, lookOf } from '../looks/looks'
import { jumpToSection } from '../../components/sectionJump'

const props = defineProps<{
  projectId: string
  destination?: ProjectDestination
  isFocused: () => boolean
  intents: ProjectIntents
}>()

const { project, loaded, loading, loadFailed, refreshFailed, retry } = useProjectDetail(() => props.projectId)
// The page does not refetch on reconnect by itself: a copy read from this device's cache is replaced then.
const connected = useConnected(retry)

watch(() => project.value?.id, (id) => {
  if (id) window.prksActivity?.opened('project', id, project.value?.title ?? '')
}, { immediate: true })

const rootEl = ref<HTMLElement | null>(null)
const documentPanelId = newDomId()
const bibliographyParts = computed(() => (project.value ? projectBibliographyParts(project.value) : []))

const sections = [
  ['overview', 'projects.detail.overview', 'clipboardList'],
  ['questions', 'projects.detail.questions', 'circle-help'],
  ['problems', 'projects.detail.openProblems', 'flag'],
  ['links', 'projects.detail.links', 'link'],
] as const

function jumpTo(section: typeof sections[number][0]): void {
  resetFind()
  jumpToSection(rootEl.value?.querySelector<HTMLElement>('[aria-labelledby="prks-project-' + section + '-h"]'))
}

// Resolve a reference inside this pane once, even when the first read is
// asynchronous. Subsequent sync updates must not take focus from an editor.
const missingDestination = computed(() => {
  const target = props.destination
  const current = project.value
  if (!target || !current) return false
  const records = target.kind === 'question' ? current.questions : current.links
  return !records.some(record => record.id === target.id)
})
function followReference() {
  const destination = props.destination
  if (!destination || !project.value || !rootEl.value) return
  const attr = destination.kind === 'question' ? 'data-prks-project-question' : 'data-prks-project-link'
  const rows = rootEl.value.querySelectorAll<HTMLElement>('[' + attr + ']')
  const row = Array.from(rows).find(item => item.getAttribute(attr) === destination.id)
  if (!row) return
  if (destination.kind === 'link') revealLink(destination.id)
  row.setAttribute('data-project-arrival', '')
  row.tabIndex = -1
  void nextTick(() => {
    if (!rootEl.value?.contains(row) || props.destination !== destination || !props.intents.owned()) return
    if (!props.isFocused()) return
    row.focus({ preventScroll: true })
    row.scrollIntoView?.({ block: 'start' })
  })
}

onMounted(followReference)
// The row of a link is in the list only.
watch(() => props.destination, (next) => { if (next?.kind === 'link') timelineChosen.value = false })
watch([() => project.value?.id, () => props.destination?.kind, () => props.destination?.id],
  followReference, { flush: 'post' })

function onViewGraph(): void {
  const hash = window.prksGraphFocusHash?.('project', props.projectId)
  if (hash) window.prksNavigate?.(hash)
}
const editingOverview = ref(false)

function finishOverview(): void {
  const focused = rootEl.value?.querySelector('[data-project-editor="overview"]')?.contains(document.activeElement)
  editingOverview.value = false
  if (focused) void nextTick(() => rootEl.value?.querySelector<HTMLButtonElement>('#prks-project-overview-edit')?.focus())
}

const deleting = ref(false)
const adding = ref(false)
const addStatus = ref<EditStatus | null>(null)

const editing = projectEditing(props.projectId, () => project.value as ProjectDetail, props.intents)
provide(projectEditingKey, editing)
provide(highlightsRecordKey, computed(() => (
  project.value ? { type: 'project' as const, id: project.value.id, name: project.value.title } : null
)))
onBeforeUnmount(() => editing.close())
// A save can finish while the editor is unmounted, so its `done` event never arrives.
// Recovered text opens the editor from the drafts list.
watch(
  () => editing.isOpen({ kind: 'project', id: props.projectId }),
  (open, was) => {
    if (open) editingOverview.value = true
    else if (was) editingOverview.value = false
  },
)

const forest = computed(() => (project.value ? questionForest(project.value) : { questions: [], openProblems: [] }))
const questionIds = computed(() => forest.value.questions.map((node) => node.question.id))
const problemIds = computed(() => forest.value.openProblems.map((node) => node.question.id))
const ordering = ref<QuestionKind | null>(null)
function canOrder(nodes: readonly QuestionNode[]): boolean {
  return nodes.length > 1 || nodes.some((node) => canOrder(node.children))
}
watch(() => props.projectId, () => { ordering.value = null })
watch(
  () => ordering.value && canOrder(ordering.value === 'question' ? forest.value.questions : forest.value.openProblems),
  (orderable) => { if (orderable === false) ordering.value = null },
)
const linkedIds = (type: 'person' | 'work') => [...new Set(
  (project.value?.links ?? []).filter((link) => link.target.type === type).map((link) => link.target.id))]
const timelinePeople = computed(() => linkedIds('person'))
const timelineWorks = computed(() => linkedIds('work'))
const timelineChosen = ref(false)
const showTimeline = computed(() => timelineChosen.value && timelinePeople.value.length + timelineWorks.value.length > 0)
const linkGroups = computed(() => (project.value ? projectLinkGroups(project.value.links) : []))
const projectLinkCount = computed(() => linkGroups.value.reduce((sum, group) => sum + group.links.length, 0))
const linkFilterId = projectEditorDomId('linked-search')
const linkQuery = ref('')
const linkFilterFocus = useFocusHold()
const matchingLinks = computed(() => {
  const query = linkQuery.value.trim()
  const ids = new Set<string>()
  for (const group of linkGroups.value) {
    for (const link of group.links) if (!query || matchesProjectLink(link, query)) ids.add(link.id)
  }
  return ids
})
/** The editor of a link of the project itself is in the list only. */
function showEditorOf({ kind, id }: EditedRecord): void {
  if (kind === 'link' && project.value?.links.some((link) => link.id === id && !link.question_id)) timelineChosen.value = false
}
/** Clear the Linked records filter only when it hides this link. */
function revealLink(id: string): void {
  timelineChosen.value = false
  if (linkQuery.value && !matchingLinks.value.has(id) &&
    linkGroups.value.some(group => group.links.some(link => link.id === id))) linkQuery.value = ''
}
const visibleLinks = computed(() => {
  const ids = new Set(matchingLinks.value)
  // Keep an inline editor reachable, including a recovered draft.
  for (const group of linkGroups.value) {
    for (const link of group.links) if (editing.isOpen({ kind: 'link', id: link.id })) ids.add(link.id)
  }
  return ids
})

const finding = ref(false)
const returnIndex = ref(-1)
const findQuery = ref('')
const selected = ref<string | null>(null)
const results = computed(() => project.value && (finding.value || selected.value)
  ? findInProject(project.value, findQuery.value) : [])
const matchIndex = computed(() => results.value.findIndex(result => result.key === selected.value))
const current = computed(() => results.value[matchIndex.value])

function resetFind() {
  finding.value = false
  selected.value = null
  findQuery.value = ''
}

watch(() => props.projectId, resetFind)
watch(linkQuery, () => {
  if (selected.value?.startsWith('link:') && linkQuery.value) resetFind()
})
watch(current, match => {
  if (!match && selected.value) resetFind()
})

function showFinder() {
  returnIndex.value = matchIndex.value
  finding.value = true
  selected.value = null
}

function closeFinder() {
  resetFind()
  void nextTick(() => rootEl.value?.querySelector<HTMLButtonElement>('[data-project-find-open]')?.focus())
}

async function chooseMatch(key: string) {
  if (key.startsWith('link:')) revealLink(key.slice('link:'.length))
  selected.value = key
  finding.value = false
  await nextTick()
  const bar = rootEl.value?.querySelector<HTMLElement>('[data-project-match]')
  bar?.focus({ preventScroll: true })
  bar?.scrollIntoView?.({ block: 'start' })
}

provide(projectFindKey, {
  current,
  position: computed(() => t('projects.find.position', { index: matchIndex.value + 1, count: results.value.length })),
  multiple: computed(() => results.value.length > 1),
  step(direction) {
    const count = results.value.length
    if (count) void chooseMatch(results.value[(matchIndex.value + direction + count) % count].key)
  },
  back: showFinder,
  close() {
    const row = rootEl.value?.querySelector('[data-project-match]')?.parentElement
    resetFind()
    if (row) {
      row.tabIndex = -1
      row.focus({ preventScroll: true })
    }
  },
})

/** Every record that a section shows, nested ones too, so the header and the sections agree. */
const questionCounts = computed(() => ({
  questions: questionTreeSize(forest.value.questions),
  problems: questionTreeSize(forest.value.openProblems),
}))

const headerIcon = computed(() => window.prksPageHeaderIconHtml?.('telescope', project.value) ?? '')
watch(headerIcon, () => window.prksRefreshIcons?.(rootEl.value), { flush: 'post' })

function chooseLook(): void {
  const current = project.value
  if (!current) return
  const shown = lookOf(current)
  openLook({
    name: current.title,
    icon: 'telescope',
    look: shown,
    subfolders: 0,
    async save(look) {
      const outcome = await editing.saveProject(lookChanges(shown, look), current.revision)
      return { reason: outcome && (editStatusText(outcome) || null) }
    },
  })
}

const summaryParts = computed(() => {
  const p = project.value
  if (!p) return []
  const open = p.questions.filter((q) => q.kind === 'question' && (q.state === 'open' || q.state === 'partly_answered')).length
  const { questions, problems } = questionCounts.value
  return [
    { text: projectStateLabel(p.state) },
    questions ? { text: t('projects.index.questions', { count: questions }) } : null,
    open ? { text: t('projects.index.openQuestions', { count: open }) } : null,
    problems ? { text: t('projects.index.openProblems', { count: problems }) } : null,
    p.links.length ? { text: t('projects.index.links', { count: p.links.length }) } : null,
  ].filter((part): part is { text: string } => part !== null)
})

async function addRoot(kind: QuestionKind): Promise<void> {
  if (adding.value) return
  adding.value = true
  try {
    addStatus.value = await editing.addQuestion(kind, null)
  } finally {
    adding.value = false
  }
}

async function linkToProject(): Promise<void> {
  if (adding.value) return
  adding.value = true
  try {
    addStatus.value = await editing.linkRecord(null, 'related')
  } finally {
    adding.value = false
  }
}

async function onDelete(): Promise<void> {
  if (deleting.value || !project.value) return
  deleting.value = true
  try {
    if (await props.intents.remove(project.value.id, project.value.title)) editing.close()
  } finally {
    deleting.value = false
  }
}

function refreshIcons(): void {
  window.prksRefreshIcons?.(rootEl.value)
}

onMounted(refreshIcons)
watch(project, refreshIcons, { flush: 'post' })
</script>

<template>
  <div ref="rootEl" data-prks-project-detail-view>
    <p class="prks-sr-only" role="status" data-prks-project-arrival-status>{{ missingDestination ? t('projects.references.missing') : '' }}</p>
    <PrksState v-if="loading" kind="loading" :message="t('projects.detail.loading')" />
    <template v-else-if="loadFailed">
      <PrksPageState
        v-if="!connected"
        kind="unsaved"
        :reason="t('projects.detail.unavailable')"
        :on-retry="retry"
      />
      <PrksPageState v-else kind="failed" :reason="t('projects.detail.loadError')" :page="t('routes.state.thisPage')" :on-retry="retry" />
      <ProjectRefusedChanges :project-id="projectId" :intents="intents" />
      <ProjectRecoveredDrafts :intents="intents" />
    </template>
    <template v-else-if="loaded && !project">
      <PrksPageState
        kind="missing"
        :reason="t('projects.detail.notFound')"
        record="project"
        :list="{ label: t('routes.projects.title'), href: '#/projects' }"
      />
      <ProjectRefusedChanges :project-id="projectId" :intents="intents" />
      <ProjectRecoveredDrafts v-if="!deleting" :intents="intents" />
      <ProjectStrandedDrafts v-if="!deleting" :intents="intents" />
    </template>
    <template v-else-if="project">
      <div class="prks-page-header page-header prks-record-header">
        <div class="page-header__title-row prks-record-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ t('projects.detail.kicker') }}</p>
            <div class="prks-pin-title">
              <h1 class="prks-page-title">
                <span class="work-html-slot" aria-hidden="true" v-html="headerIcon"></span>
                {{ project.title }}
              </h1>
              <PinButton type="project" :id="project.id" :title="project.title" :record="project" />
            </div>
            <PrksRelSummary :parts="summaryParts" />
          </div>
          <div class="page-header__actions">
            <PrksButton
              icon="search"
              data-project-find-open
              :compact-label="t('projects.find.open')"
              :aria-expanded="finding"
              @click="finding ? closeFinder() : showFinder()"
            />
            <PrksButton
              v-if="bibliographyParts.length"
              icon="quote"
              :compact-label="t('citations.annotated.title')"
              data-prks-role="project-annotated-bibliography"
              @click="openAnnotatedBibliography({ title: project.title, parts: bibliographyParts })"
            />
            <PrksButton
              icon="file-down"
              :compact-label="t('work.notes.export.title')"
              data-prks-role="project-document"
              :popovertarget="documentPanelId"
            />
            <PrksButton icon="share-2" :compact-label="t('common.action.viewGraph')" id="prks-project-view-graph" @click="onViewGraph" />
            <PrksButton icon="palette" :compact-label="t('looks.title')" data-prks-edit data-prks-role="project-look" @click="chooseLook" />
            <PrksButton
              icon="trash"
              :compact-label="t('projects.detail.deleteProject')"
              id="prks-project-delete"
              variant="quiet-danger"
              class="prks-page-action--destructive"
              :busy="deleting"
              :busy-label="t('common.status.deleting')"
              @click="onDelete"
            />
          </div>
        </div>
      </div>
      <NoteExport
        :id="documentPanelId"
        :source="(signal) => (project ? projectDocument(project, signal) : null)"
        button="[data-prks-role='project-document']"
        within="[data-prks-project-detail-view]"
      />
      <PrksInlineMessage v-if="missingDestination">
        {{ t('projects.references.missing') }}
      </PrksInlineMessage>
      <PrksInlineMessage v-if="refreshFailed" tone="error" status data-prks-project-refresh-error>
        {{ t('projects.detail.refreshError') }}
        <PrksButton variant="secondary" size="sm" data-prks-role="project-refresh-retry" @click="retry">
          {{ t('projects.index.tryAgain') }}
        </PrksButton>
      </PrksInlineMessage>

      <ProjectFinder
        v-if="finding"
        v-model="findQuery"
        :results="results"
        :return-index="returnIndex"
        @choose="chooseMatch"
        @close="closeFinder"
      />
      <nav v-else class="prks-toolbar project-sections" :aria-label="project.title">
        <PrksButton v-for="[section, label, icon] in sections" :icon="icon" :key="section" @click="jumpTo(section)">
          {{ t(label) }}
        </PrksButton>
      </nav>
      <div class="research-entity prks-project">
        <ProjectRefusedChanges :project-id="projectId" :intents="intents" />
        <ProjectRecoveredDrafts v-if="!deleting" :intents="intents" @resume="showEditorOf" />
      <ProjectStrandedDrafts v-if="!deleting" :intents="intents" />
        <section class="research-entity__section" aria-labelledby="prks-project-overview-h">
          <ProjectMatchBar kind="overview" :id="project.id" />
          <PrksResearchSectionHead
            :title="t('projects.detail.overview')"
            heading-id="prks-project-overview-h"
            :action-id="editingOverview ? undefined : 'prks-project-overview-edit'"
            :action-label="editingOverview ? undefined : t('common.action.edit')"
            @action="editingOverview = true"
          />
          <ProjectOverviewEditor v-if="editingOverview" :project="project" @done="finishOverview" />
          <dl v-else class="prks-project-overview">
            <dt>{{ t('projects.detail.purpose') }}</dt>
            <dd class="prks-project-text" data-prks-role="project-purpose">
              <LinkedText :text="project.purpose || t('projects.detail.noPurpose')" />
            </dd>
            <template v-if="project.scope">
              <dt>{{ t('projects.detail.scope') }}</dt>
              <dd class="prks-project-text" data-prks-role="project-scope"><LinkedText :text="project.scope" /></dd>
            </template>
            <template v-if="project.description">
              <dt>{{ t('projects.detail.description') }}</dt>
              <dd class="prks-project-text" data-prks-role="project-description"><LinkedText :text="project.description" /></dd>
            </template>
          </dl>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-project-questions-h">
          <PrksResearchSectionHead
            :title="t('projects.detail.questions')"
            heading-id="prks-project-questions-h"
            :count="questionCounts.questions"
            action-icon="plus"
            action-id="prks-project-add-question"
            :action-busy="adding"
            :action-label="t('projects.detail.addQuestion')"
            @action="addRoot('question')"
          >
            <template #actions>
              <PrksButton
                v-if="canOrder(forest.questions)"
                size="sm"
                :icon="ordering === 'question' ? 'check' : 'list-ordered'"
                :compact-label="ordering === 'question' ? t('projects.question.finishOrdering') : t('projects.question.reorder')"
                data-order-questions="question"
                @click="ordering = ordering === 'question' ? null : 'question'"
              />
            </template>
          </PrksResearchSectionHead>
          <ol v-if="forest.questions.length" class="prks-project-questions">
            <ProjectQuestionNode
              v-for="node in forest.questions"
              :key="node.question.id"
              :node="node"
              :siblings="questionIds"
              :ordering="ordering === 'question'"
            />
          </ol>
          <p v-else class="meta-row">{{ t('projects.detail.noQuestions') }}</p>
        </section>

        <section class="research-entity__section" aria-labelledby="prks-project-problems-h">
          <PrksResearchSectionHead
            :title="t('projects.detail.openProblems')"
            heading-id="prks-project-problems-h"
            :count="questionCounts.problems"
            :sub="t('projects.detail.openProblemHelp')"
            action-icon="plus"
            action-id="prks-project-add-problem"
            :action-busy="adding"
            :action-label="t('projects.detail.addOpenProblem')"
            @action="addRoot('open_problem')"
          >
            <template #actions>
              <PrksButton
                v-if="canOrder(forest.openProblems)"
                size="sm"
                :icon="ordering === 'open_problem' ? 'check' : 'list-ordered'"
                :compact-label="ordering === 'open_problem' ? t('projects.question.finishOrdering') : t('projects.question.reorderProblems')"
                data-order-questions="open_problem"
                @click="ordering = ordering === 'open_problem' ? null : 'open_problem'"
              />
            </template>
          </PrksResearchSectionHead>
          <ol v-if="forest.openProblems.length" class="prks-project-questions">
            <ProjectQuestionNode
              v-for="node in forest.openProblems"
              :key="node.question.id"
              :node="node"
              :siblings="problemIds"
              :ordering="ordering === 'open_problem'"
            />
          </ol>
          <p v-else class="meta-row">{{ t('projects.detail.noOpenProblems') }}</p>
        </section>
        <PrksEditStatus :status="addStatus" />

        <section
          class="research-entity__section"
          :class="{ 'project-links-filtered': linkQuery }"
          aria-labelledby="prks-project-links-h"
          v-on="linkFilterFocus.section"
        >
          <PrksResearchSectionHead
            :title="t('projects.detail.links')"
            heading-id="prks-project-links-h"
            :count="projectLinkCount"
            action-icon="link"
            action-id="prks-project-link-record"
            :action-busy="adding"
            :action-label="t('projects.link.linkRecord')"
            @action="linkToProject"
          >
            <template v-if="timelinePeople.length || timelineWorks.length" #actions>
              <ViewSwitch v-model="timelineChosen" />
            </template>
          </PrksResearchSectionHead>
          <PeopleTimeline v-if="showTimeline" :people="timelinePeople" :works="timelineWorks" />
          <template v-else>
          <PrksNameFilter
            v-if="projectLinkCount >= 5 || linkQuery || linkFilterFocus.held.value"
            v-model="linkQuery"
            v-on="linkFilterFocus.filter"
            class="project-link-filter"
            :input-id="linkFilterId"
            :label="t('projects.detail.searchLinks')"
            :placeholder="t('projects.detail.searchLinks')"
          />
          <PrksScopeLine v-if="linkQuery" :shown="matchingLinks.size" :total="projectLinkCount" :filter="linkQuery" />
          <template v-if="linkGroups.length">
            <p v-if="!matchingLinks.size" class="meta-row">{{ t('common.noResults') }}</p>
            <div
              v-for="group in linkGroups"
              v-show="group.links.some(link => visibleLinks.has(link.id))"
              :key="group.type"
              class="prks-project-evidence"
              :data-prks-link-group="group.type"
            >
              <p class="prks-project-question__label">{{ targetTypeLabel(group.type) }}</p>
              <ul class="prks-project-links">
                <ProjectLinkItem
                  v-for="link in group.links"
                  v-show="visibleLinks.has(link.id)"
                  :key="link.id"
                  :link="link"
                  :on-question="false"
                />
              </ul>
            </div>
          </template>
          <p v-else class="meta-row">{{ t('projects.detail.noLinks') }}</p>
          </template>
        </section>
        <OnMapsSection kind="project" :id="project.id" />
      </div>
    </template>
  </div>
</template>

<style scoped>
[data-prks-project-detail-view] {
  container: project / inline-size;
  max-width: 46rem;
}
.page-header__title-row { flex-wrap: wrap; }
.prks-page-title { flex-wrap: nowrap; }
.page-header__title-row > :first-child { flex: 1 1 11rem; min-width: 0; }
.page-header__actions { max-width: 100%; }
.project-sections {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0;
  margin-bottom: var(--space-md);
}
/* Keep the outline inside the narrow pane. Reserve the inset on arrival
   so moving focus to Edit or Unlink never shifts a target under a tap. */
.prks-project :deep([data-project-arrival]) {
  scroll-margin-top: clamp(8rem, 32svh, 18rem);
}
.prks-project :deep(.prks-project-link[data-project-arrival]),
.prks-project :deep([data-project-arrival] > .prks-project-question__head) {
  padding: var(--space-sm);
}
.prks-project :deep(.prks-project-link[data-project-arrival]:focus),
.prks-project :deep([data-project-arrival]:focus > .prks-project-question__head) {
  background: var(--accent-soft);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.prks-project :deep(.prks-project-question[data-project-arrival]:focus) {
  outline: none;
}
.prks-project > section { scroll-margin-top: 7rem; }
.prks-project :deep(.prks-project-form) {
  gap: var(--space-md);
  max-width: none;
  margin-block: var(--space-sm);
}
.prks-project :deep(.prks-project-question__actions),
.prks-project :deep(.prks-project-link__actions) {
  max-width: 100%;
}
.prks-project :deep(.prks-project-question__link-actions) {
  margin-top: var(--space-sm);
}
@container project (max-width: 36rem) {
  .project-sections { align-items: stretch; }
  .project-sections .prks-btn {
    flex-direction: column;
    justify-content: flex-start;
    gap: var(--space-xs);
    min-width: 0;
    padding: var(--space-sm) var(--space-xs);
    white-space: normal;
    overflow-wrap: anywhere;
    font-size: var(--text-xs);
  }
  .prks-project-overview { grid-template-columns: minmax(0, 1fr); }
  .prks-project-overview dd + dt { margin-top: var(--space-sm); }
  .prks-project :deep(.prks-project-question__actions) {
    flex-shrink: 1;
    column-gap: 0;
  }
  .prks-project :deep(.prks-project-question__actions .prks-btn) { padding-inline: var(--space-xs); }
}
@media (any-pointer: coarse), (max-width: 900px) {
  .prks-project :deep(.prks-btn) {
    min-height: 44px;
    min-width: 44px;
  }
}
.project-link-filter {
  margin: var(--space-sm) var(--space-xs);
}
.project-link-filter :deep(input) {
  width: 100%;
}
@media (max-width: 900px), (any-pointer: coarse) {
  /* This is the last section. While the on-screen keyboard is up, keep the
     input from dropping behind it when the list shrinks to a few matches. */
  .project-links-filtered:focus-within {
    min-block-size: calc(100svh - 9rem);
  }
  .project-link-filter :deep(input) {
    min-height: 44px;
    font-size: max(1rem, 16px);
  }
  .project-link-filter :deep(button) {
    width: 44px;
    height: 44px;
  }
}
</style>
