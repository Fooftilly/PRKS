<script setup lang="ts">
import WorkArgumentsSection from '../arguments/WorkArgumentsSection.vue'
import WorkPassagesSection from '../passages/WorkPassagesSection.vue'
import { assetIdOf } from '../passages/model'
import NoteMentionsSection from '../note-mentions/NoteMentionsSection.vue'
import MoreFilesCard from '../more-files/MoreFilesCard.vue'
import OnMapsSection from '../pictures/OnMapsSection.vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import I18nText from '../../i18n/I18nText'
import { computed } from 'vue'
import PinButton from '../pins/PinButton.vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksStatusBadge from '../../components/PrksStatusBadge.vue'
import WorkPeopleList from './WorkPeopleList.vue'
import WorkStatusControl from './WorkStatusControl.vue'
import WorkCiteButtons from '../citations/WorkCiteButtons.vue'
import PrksButton from '../../components/PrksButton.vue'
import WorkTagList from './WorkTagList.vue'
import WorkCitation from '../citations/WorkCitation.vue'
import { paperSearchHref } from './paper-copy'
import { savedFromLine, workPanelBibFields, type WorkPanelReadModel } from './panel-read'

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
    files: boolean
    passages: boolean
  }
}>()

const savedFrom = computed(() => props.model.editor.savedFrom && savedFromLine(props.model.editor.savedFrom))

/* What the formatted citation is built from; a change re-reads it. */
const citationRevision = computed(() => {
  const d = props.model.display
  return JSON.stringify([
    d.title, d.docType.value, d.year, d.publishedDisplay, d.publisher, d.location, d.edition, d.journal,
    d.volume, d.issue, d.pages, d.isbn, d.doi, d.sourceUrl, d.authorText,
    d.archiveName, d.archiveCollection, d.archiveBox, d.archiveFolder,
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
    <div class="prks-pin-title">
      <p class="card-title">{{ model.display.title }}</p>
      <PinButton type="work" :id="model.workId" :title="model.display.title" />
    </div>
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
      <strong>{{ model.display.docType.value === 'archival' ? t('work.panel.date') : t('work.panel.published') }}</strong> {{ model.display.publishedDisplay }}
    </p>
  </Teleport>

  <Teleport v-if="slots.bib" to="[data-prks-role='work-bib-rows']">
    <p v-for="field in workPanelBibFields(model.display)" :key="field.field" class="meta-row">
      <strong>{{ field.field === 'quote_permission' ? field.label : t('work.panel.fieldLabel', { label: field.label }) }}</strong>{{ ' ' }}
      <a v-if="field.field === 'publisher'" class="route-sidebar__link" :href="publisherHref(field.value)">{{
        field.value
      }}</a>
      <a v-else-if="field.field === 'copy_kind'" class="route-sidebar__link" :href="paperSearchHref(model.display.paperPlace)">{{ field.value }}</a>
      <template v-else>{{ field.value }}</template>
    </p>
  </Teleport>

  <Teleport v-if="slots.source" to="[data-prks-role='work-panel-source']">
    <p v-if="model.display.showOriginalUrl" class="meta-row">
      <strong>{{ t('work.panel.sourceUrlLabel') }}</strong>{{ ' ' }}
      <a v-if="model.display.sourceUrlHref" :href="model.display.sourceUrlHref" target="_blank" rel="noopener noreferrer">{{ model.display.sourceUrl }}</a>
      <template v-else>{{ model.display.sourceUrl }}</template>
    </p>
    <p v-if="savedFrom" class="meta-row" data-prks-saved-from>
      <strong>{{ t('work.panel.savedFrom') }}</strong>{{ ' ' }}
      <a v-if="savedFrom.href" :href="savedFrom.href" target="_blank" rel="noopener noreferrer">{{ savedFrom.text }}</a>
      <template v-else>{{ savedFrom.text }}</template>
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
      :file-asset-id="assetIdOf(model.editor.book?.url ?? model.editor.filePath)"
      :book="!!model.editor.book"
      :work-title="model.display.title"
    />
  </Teleport>

  <Teleport v-if="slots.mentions" to="[data-prks-role='work-panel-mentions']">
    <NoteMentionsSection type="work" :id="model.workId" :name="model.display.title" variant="card" />
  </Teleport>

  <Teleport v-if="slots.projects" to="[data-prks-role='work-panel-projects']">
    <ProjectReferencesSection target-type="work" :target-id="model.workId" variant="card" />
    <OnMapsSection kind="work" :id="model.workId" variant="card" />
  </Teleport>

  <Teleport v-if="slots.files" to="[data-prks-role='work-panel-files']">
    <MoreFilesCard :key="model.workId" :work-id="model.workId" :owner-tab-id="model.ownerTabId" :source-kind="model.editor.sourceKind" />
  </Teleport>

  <Teleport v-if="slots.people" to="[data-prks-role='work-people-read']">
    <WorkPeopleList :work-id="model.workId" :people="model.display.people" />
  </Teleport>

  <Teleport v-if="slots.tags" to="[data-prks-role='work-tags-read']">
    <WorkTagList :tags="model.display.tags" />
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
