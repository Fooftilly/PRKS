<script setup lang="ts">
import WorkArgumentsSection from '../arguments/WorkArgumentsSection.vue'
import WorkPassagesSection from '../passages/WorkPassagesSection.vue'
import { assetIdOf } from '../passages/model'
import NoteMentionsSection from '../note-mentions/NoteMentionsSection.vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import I18nText from '../../i18n/I18nText'
import { roleLabel } from '../../domain/labels'
import { computed } from 'vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksStatusBadge from '../../components/PrksStatusBadge.vue'
import WorkStatusControl from './WorkStatusControl.vue'
import WorkCiteButtons from '../citations/WorkCiteButtons.vue'
import PrksButton from '../../components/PrksButton.vue'
import WorkCitation from '../citations/WorkCitation.vue'
import { workPanelBibFields, type WorkPanelPerson, type WorkPanelReadModel } from './panel-read'

const props = defineProps<{
  model: WorkPanelReadModel
  slots: {
    summary: boolean
    identity: boolean
    dates: boolean
    bib: boolean
    source: boolean
    people: boolean
    tags: boolean
    folder: boolean
    playlist: boolean
    citation: boolean
    arguments: boolean
    mentions: boolean
    projects: boolean
    passages: boolean
  }
}>()

/* What the formatted citation is built from; a change re-reads it. */
const citationRevision = computed(() => {
  const d = props.model.display
  return JSON.stringify([
    d.title, d.docType.value, d.year, d.publishedDisplay, d.publisher, d.location, d.edition, d.journal,
    d.volume, d.issue, d.pages, d.isbn, d.doi, d.sourceUrl, d.authorText,
    d.people.map((person) => [person.personId, person.roleType, person.displayName]),
  ])
})

const summaryParts = computed(() => {
  const display = props.model.display
  const parts: { key: string; text: string; href?: string }[] = [
    { key: 'status', text: display.status },
    { key: 'type', text: display.docType.label },
  ]
  if (display.folder) {
    parts.push({
      key: 'folder',
      text: display.folder.title,
      href: display.folder.id ? `#/folders/${encodeURIComponent(display.folder.id)}` : undefined,
    })
  }
  parts.push({
    key: 'people',
    text: t('work.panel.peopleCount', { count: display.peopleCount }),
  })
  parts.push({
    key: 'tags',
    text: t('work.panel.tagCount', { count: display.tagsCount }),
  })
  return parts.filter((part) => part.text.trim())
})

function peopleGroups(people: readonly WorkPanelPerson[]): { role: string; people: WorkPanelPerson[] }[] {
  const order: string[] = []
  const groups = new Map<string, WorkPanelPerson[]>()
  for (const person of people) {
    const role = person.roleType || 'Linked'
    if (!groups.has(role)) {
      groups.set(role, [])
      order.push(role)
    }
    groups.get(role)?.push(person)
  }
  return order.map((role) => ({ role, people: groups.get(role) ?? [] }))
}

function personHref(personId: string): string {
  return `#/people/${encodeURIComponent(personId)}`
}

function tagHref(name: string): string {
  return `#/search?tag=${encodeURIComponent(name)}`
}

function folderHref(id: string): string {
  return `#/folders/${encodeURIComponent(id)}`
}

function publisherHref(value: string): string {
  return `#/search?publisher=${encodeURIComponent(value.trim())}`
}
</script>

<template>
  <Teleport v-if="slots.summary" to="[data-prks-role='work-panel-summary']">
    <p v-if="summaryParts.length" class="prks-state-summary">
      <template v-for="(part, index) in summaryParts" :key="part.key">
        <span v-if="index > 0" class="prks-summary-sep" aria-hidden="true"> · </span>
        <a v-if="part.href" class="prks-summary-link" :href="part.href">{{ part.text }}</a>
        <template v-else>{{ part.text }}</template>
      </template>
    </p>
  </Teleport>

  <Teleport v-if="slots.identity" to="[data-prks-role='work-panel-identity']">
    <p class="card-title">{{ model.display.title }}</p>
    <div class="card-heading-row card-heading-row--wrap">
      <span class="meta-row">{{ t('work.panel.status') }}</span>
      <PrksStatusBadge v-if="readOnly" :status="model.display.status" />
      <WorkStatusControl v-else :key="model.workId" :work-id="model.workId" :status="model.display.status" />
    </div>
    <div class="card-heading-row card-heading-row--wrap">
      <span class="meta-row">{{ t('work.panel.docType') }}</span>
      <PrksDocType :type="model.display.docType.value" />
    </div>
    <WorkCiteButtons :work-id="model.workId" :work-style="model.display.citationStyle" />
    <div v-if="model.display.mySummary || !readOnly" class="my-summary" data-prks-role="work-my-summary">
      <h4 v-if="model.display.mySummary" class="my-summary__title">{{ t('work.panel.mySummary') }}</h4>
      <p v-if="model.display.mySummary" class="my-summary__text">{{ model.display.mySummary }}</p>
      <PrksButton
        v-if="!readOnly" variant="ghost" size="sm" icon="pencil"
        data-prks-action="work-details-mode" data-prks-action-arg="metadata" data-work-focus="summary"
      >{{ model.display.mySummary ? t('work.panel.editSummary') : t('work.panel.writeSummary') }}</PrksButton>
    </div>
    <p v-if="model.editor.pdfWithoutText" class="meta-row" data-prks-role="work-pdf-without-text">
      {{ t('work.panel.missingText') }}
    </p>
  </Teleport>

  <Teleport v-if="slots.dates" to="[data-prks-role='work-panel-dates']">
    <p v-if="model.display.year" class="meta-row"><strong>{{ t('work.panel.year') }}</strong> {{ model.display.year }}</p>
    <p v-if="model.display.showPublishedDate && model.display.publishedDisplay" class="meta-row">
      <strong>{{ t('work.panel.published') }}</strong> {{ model.display.publishedDisplay }}
    </p>
  </Teleport>

  <Teleport v-if="slots.bib" to="[data-prks-role='work-bib-rows']">
    <p v-for="field in workPanelBibFields(model.display)" :key="field.field" class="meta-row">
      <strong>{{ t('work.panel.fieldLabel', { label: field.label }) }}</strong>{{ ' ' }}
      <a v-if="field.field === 'publisher'" class="route-sidebar__link" :href="publisherHref(field.value)">{{
        field.value
      }}</a>
      <template v-else>{{ field.value }}</template>
    </p>
  </Teleport>

  <Teleport v-if="slots.source" to="[data-prks-role='work-panel-source']">
    <p v-if="model.display.showOriginalUrl" class="meta-row">
      <strong>{{ t('work.panel.sourceUrlLabel') }}</strong>{{ ' ' }}
      <a v-if="model.display.sourceUrlHref" :href="model.display.sourceUrlHref" target="_blank" rel="noopener noreferrer">{{ model.display.sourceUrl }}</a>
      <template v-else>{{ model.display.sourceUrl }}</template>
    </p>
    <p v-if="model.display.abstract" class="meta-row"><strong>{{ t('work.panel.abstract') }}</strong> {{ model.display.abstract }}</p>
    <p
      v-if="!model.display.hasBibliographicText"
      class="meta-row meta-row--muted-italic"
      data-prks-role="work-meta-empty"
    >
      {{ t('work.panel.noMetadata') }}
    </p>
  </Teleport>

  <Teleport v-if="slots.citation" to="[data-prks-role='work-panel-citation']">
    <WorkCitation :work-id="model.workId" :work-style="model.display.citationStyle" :revision="citationRevision" />
  </Teleport>

  <Teleport v-if="slots.arguments" to="[data-prks-role='work-panel-arguments']">
    <WorkArgumentsSection :work-id="model.workId" />
  </Teleport>

  <Teleport v-if="slots.passages" to="[data-prks-role='work-panel-passages']">
    <WorkPassagesSection
      :work-id="model.workId"
      :owner-tab-id="model.ownerTabId"
      :owner-generation="model.ownerGeneration"
      :pdf-asset-id="assetIdOf(model.editor.filePath)"
      :work-title="model.display.title"
    />
  </Teleport>

  <Teleport v-if="slots.mentions" to="[data-prks-role='work-panel-mentions']">
    <NoteMentionsSection type="work" :id="model.workId" :name="model.display.title" variant="card" />
  </Teleport>

  <Teleport v-if="slots.projects" to="[data-prks-role='work-panel-projects']">
    <ProjectReferencesSection target-type="work" :target-id="model.workId" variant="card" />
  </Teleport>

  <Teleport v-if="slots.people" to="[data-prks-role='work-people-read']">
    <p v-if="model.display.people.length === 0" class="meta-row work-linked-persons__empty">{{ t('work.panel.noPeople') }}</p>
    <div v-for="group in peopleGroups(model.display.people)" :key="group.role" class="work-linked-persons__role">
      <h4 class="work-linked-persons__role-title">{{ roleLabel(group.role) }}</h4>
      <div class="tag-cloud">
        <span
          v-for="person in group.people"
          :key="`${group.role}:${person.personId}:${person.orderIndex}`"
          class="work-linked-persons__chip tag"
        >
          <a
            class="work-linked-persons__chip-link"
            :href="personHref(person.personId)"
            :title="person.displayName !== person.canonicalName ? t('work.panel.profile', { name: person.canonicalName }) : undefined"
          >
            <span class="prks-icon prks-icon--sm" data-lucide="user"></span>
            {{ person.displayName }}
          </a>
        </span>
      </div>
    </div>
  </Teleport>

  <Teleport v-if="slots.tags" to="[data-prks-role='work-tags-read']">
    <span v-if="model.display.tags.length === 0" class="work-tags-empty">{{ t('work.panel.noTags') }}</span>
    <span
      v-for="tag in model.display.tags"
      :key="tag.id || tag.name"
      class="tag work-tag-chip work-tag-chip--colored"
      :style="{ '--tag-accent': tag.color || '#6d6cf7' }"
    >
      <a class="work-tag-chip__link" :href="tagHref(tag.name)">{{ tag.name }}</a>
    </span>
  </Teleport>

  <Teleport v-if="slots.folder" to="[data-prks-role='work-folder-read']">
    <template v-if="model.display.folder && model.display.folder.id">
      <span class="meta-row">{{ t('work.panel.folder') }}</span>
      <a class="route-sidebar__link" :href="folderHref(model.display.folder.id)">{{ model.display.folder.title }}</a>
    </template>
    <span v-else class="meta-row">{{ t('work.panel.noFolder') }}</span>
  </Teleport>

  <Teleport v-if="slots.playlist" to="[data-prks-role='work-playlist-read']">
    <I18nText v-if="model.display.playlist" keypath="work.panel.playlist"><template #title><strong>{{ model.display.playlist.title }}</strong></template></I18nText>
    <template v-else>{{ t('work.panel.noPlaylist') }}</template>
  </Teleport>
</template>

<style scoped>
.my-summary { margin-block-start: var(--space-md); }
.my-summary__title { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-semibold); }
.my-summary__text { margin: var(--space-xs) 0; white-space: pre-line; overflow-wrap: anywhere; }
@media (max-width: 900px), (any-pointer: coarse) {
  .my-summary :deep(.prks-btn) { min-height: 44px; }
}
</style>
