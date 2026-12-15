<script setup lang="ts">
import { t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import PrksIcon from '../../components/PrksIcon.vue'
import { roleLabel } from '../../domain/labels'
import { computed, inject, nextTick, onUpdated, ref, useId, watch } from 'vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import {
  workCardCollectionFingerprint,
  workCardThumbOptions,
  workCardTitle,
  type PrksWorkCardWork,
} from '../../components/work-card'
import { peopleIntentsKey } from './intents'
import { usePeoplePendingAction } from './pending-action'
import type { PersonDetailProjection } from './projection'
import type { PersonFieldDraft, PersonGroupChip, PersonWorkItem } from './types'

const FIELD_KEYS = [
  'first_name',
  'last_name',
  'aliases',
  'about',
  'birth_date',
  'death_date',
  'image_url',
  'link_wikipedia',
  'link_stanford_encyclopedia',
  'link_iep',
  'links_other',
] as const

const props = defineProps<{
  projection: PersonDetailProjection
}>()

const intents = inject(peopleIntentsKey)
const { actionBusy, actionBlocked, resetPending, withBusy } = usePeoplePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const editorEl = ref<HTMLElement | null>(null)
watch(editorEl, (editor, _, onCleanup) => {
  const search = editor?.querySelector<HTMLInputElement>('#pd-group-search')
  const results = editor?.querySelector<HTMLElement>('#pd-group-results')
  if (search && results && window.prksBindComboboxKeys) {
    onCleanup(window.prksBindComboboxKeys(search, results))
  }
}, { flush: 'post' })
const modeHost = ref<HTMLElement | null>(null)
const modeId = useId()
watch(modeHost, (host) => {
  if (!host) return
  host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-person-mode-' + modeId) ?? ''
  window.prksBindWorkBrowseMode?.(host)
}, { flush: 'post' })

const worksHost = ref<HTMLElement | null>(null)
const draft = ref<PersonFieldDraft>(emptyFields())
const fieldBaseline = ref<PersonFieldDraft>(emptyFields())
const groupBaseline = ref<string[]>([])
const status = ref<string | LiveText>('')
const lastNameRequired = () => t('people.detail.lastNameRequired')
const missingName = computed(() => status.value === lastNameRequired)
const statusText = computed(() => (typeof status.value === 'function' ? status.value() : status.value))

const person = computed(() => props.projection.person)
const editing = computed(() => props.projection.editing && !!person.value)
const showForm = computed(() => editing.value && props.projection.editorActive)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const notFound = computed(
  () => !unavailable.value && (props.projection.availability === 'not-found' || !person.value),
)
const displayName = computed(() => `${person.value?.firstName || ''} ${person.value?.lastName || ''}`.trim() || 'Person')
const portraitSrc = computed(() => {
  const current = person.value
  if (!current || props.projection.offlineCached || !current.imageUrl) return ''
  return `/api/persons/${encodeURIComponent(current.id)}/profile-image`
})

function emptyFields(): PersonFieldDraft {
  return {
    first_name: '',
    last_name: '',
    aliases: '',
    about: '',
    birth_date: '',
    death_date: '',
    image_url: '',
    link_wikipedia: '',
    link_stanford_encyclopedia: '',
    link_iep: '',
    links_other: '',
  }
}

function fieldsOf(source: PersonFieldDraft | undefined): PersonFieldDraft {
  const next = emptyFields()
  if (!source) return next
  for (const key of FIELD_KEYS) next[key] = source[key] || ''
  return next
}

function groupIds(groups: readonly PersonGroupChip[]): string[] {
  return groups.map((group) => group.id).filter(Boolean)
}

function syncShared(fields: PersonFieldDraft, groups: readonly PersonGroupChip[], replaceGroups: boolean): void {
  intents?.bindDraft(props.projection.personId, fields, groups, replaceGroups)
}

watch(
  () => `${person.value?.id || ''}:${props.projection.editing ? '1' : '0'}`,
  (key, previous) => {
    if (key === previous) return
    intents?.invalidateEditSession()
    resetPending()
    status.value = ''
    if (!props.projection.editing || !person.value) return
    const session = fieldsOf(person.value.fields)
    const groups = person.value.groups
    draft.value = { ...session }
    fieldBaseline.value = { ...session }
    groupBaseline.value = groupIds(groups)
    syncShared(session, groups, true)
  },
  { immediate: true },
)

watch(
  draft,
  (fields) => {
    if (!editing.value || !person.value) return
    if (missingName.value && fields.last_name.trim()) status.value = ''
    syncShared(fields, person.value.groups, false)
  },
  { deep: true },
)

watch(
  () => person.value?.id || '',
  (id, previous) => {
    if (!previous || id === previous) return
    resetPending()
  },
)

function viewIdentity(): { id: string; generation: number; editSession: number } | null {
  const id = person.value?.id
  if (!id) return null
  return {
    id,
    generation: props.projection.generation,
    editSession: intents?.editSession() ?? 0,
  }
}

function viewStill(identity: { id: string; generation: number; editSession: number } | null): boolean {
  if (!identity) return false
  return (
    person.value?.id === identity.id &&
    props.projection.generation === identity.generation &&
    (intents?.editSession() ?? 0) === identity.editSession
  )
}

function settleOffline(): void {
  const root = rootEl.value
  if (!root || typeof window.prksApplyPersonOfflineState !== 'function') return
  window.prksApplyPersonOfflineState(root)
}

onUpdated(() => {
  settleOffline()
  const editor = editorEl.value
  if (!showForm.value || !editor || editor.dataset.prksGroupPicker === '1') return
  editor.dataset.prksGroupPicker = '1'
  intents?.mountGroups(editor)
})

function onCancel(): void {
  const id = person.value?.id
  if (!id) return
  status.value = ''
  intents?.cancelEdit(id)
}

async function onSave(): Promise<void> {
  const current = person.value
  const identity = viewIdentity()
  if (!current || !identity || !intents) return
  if (!draft.value.last_name.trim()) {
    status.value = lastNameRequired
    await nextTick()
    if (!viewStill(identity) || !missingName.value) return
    const last = editorEl.value?.querySelector<HTMLInputElement>('#pd-last-name')
    last?.focus({ preventScroll: true })
    last?.scrollIntoView?.({ block: 'center' })
    return
  }
  const draftSnapshot = { ...draft.value }
  const baselineSnapshot = { ...fieldBaseline.value }
  const groups = intents.liveGroupIds(current.id)
  const baselineGroups = groupBaseline.value.slice()
  const session = identity.editSession
  const generation = identity.generation
  await withBusy('save', async () => {
    const result = await intents.saveProfile(
      current.id,
      draftSnapshot,
      baselineSnapshot,
      groups,
      baselineGroups,
      session,
      generation,
    )
    if (!viewStill(identity) || !result) return
    if (!result.ok) status.value = result.message
    else status.value = ''
  })
}

function worksLayout(): string {
  return window.prksWorkBrowseCollectionClass?.() ?? 'card-grid'
}

function linkFile(event: MouseEvent): void {
  window.openModal?.('role-modal', { returnFocus: event.currentTarget as HTMLElement, personId: props.projection.personId })
}

function onToggleWorks(): void {
  intents?.toggleWorks(person.value?.id || '')
}

async function onUnlink(workId: string, roleType: string, orderIndex: string, title: string): Promise<void> {
  const current = person.value
  const identity = viewIdentity()
  if (!current || !identity) return
  await withBusy(`unlink:${workId}:${roleType}`, async () => {
    await intents?.removeWorkRole(current.id, workId, roleType, orderIndex, title)
    if (!viewStill(identity)) return
  })
}

function personWorkAsCard(work: PersonWorkItem): PrksWorkCardWork {
  return {
    id: work.id,
    title: work.title,
    file_path: work.filePath,
    thumb_url: work.thumbUrl,
    thumb_page: work.thumbPage,
    status: work.status,
    doc_type: work.docType,
    year: work.year,
    published_date: work.publishedDate,
    file_size_bytes: work.sizeBytes,
    linked_authors: work.linkedAuthors,
    author_text: work.authorText,
    primary_author: work.primaryAuthor,
    primary_editor: work.primaryEditor,
    source_kind: work.sourceKind,
    source_url: work.sourceUrl,
    provider: work.provider,
    provider_id: work.providerId,
  }
}

useWorkCardCollection(worksHost, {
  initWhen: () => !props.projection.offlineCached,
  source: () =>
    workCardCollectionFingerprint(person.value?.works, {
      suppressThumbnail: props.projection.offlineCached,
    }),
})
</script>

<template>
  <div ref="rootEl" data-prks-person-detail-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('people.detail.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">{{ t('common.offline.itemUnavailable') }}</PrksInlineMessage>
    </template>
    <template v-else-if="notFound">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('people.detail.notFound') }}</h2>
      </div>
    </template>
    <template v-else-if="person">
      <div class="prks-page-header page-header page-header--split">
        <h2 class="prks-page-title">{{ displayName }}</h2>
      </div>
      <div v-if="showForm" ref="editorEl" class="doc-meta-card person-panel-edit" :data-person-edit-id="person.id">
        <div class="card-heading-row card-heading-row--wrap">
          <h3>{{ t('people.detail.editProfile') }}</h3>
        </div>
        <div class="form-pane person-edit-form">
          <section class="person-edit-section" aria-labelledby="person-edit-identity-heading">
            <h4 id="person-edit-identity-heading">{{ t('people.detail.identity') }}</h4>
            <div class="form-grid-2 form-grid-2--compact">
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.firstName')" for-id="pd-first-name">
                <input id="pd-first-name" v-model="draft.first_name" type="text"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.lastName')" for-id="pd-last-name" :also-described-by="missingName ? 'pd-name-error' : undefined">
                <input id="pd-last-name" v-model="draft.last_name" type="text" aria-required="true" :aria-invalid="missingName || undefined" :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
            </div>
            <PrksInlineMessage v-if="missingName" id="pd-name-error" tone="error" data-prks-role="person-save-status">{{ statusText }}</PrksInlineMessage>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.aliases')" for-id="pd-aliases">
              <input id="pd-aliases" v-model="draft.aliases" type="text"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
          </section>
          <section class="person-edit-section" aria-labelledby="person-edit-biography-heading">
            <h4 id="person-edit-biography-heading">{{ t('people.detail.biography') }}</h4>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.about')" for-id="pd-about">
              <textarea id="pd-about" v-model="draft.about" class="textarea-sm" :aria-labelledby="labelledBy" :aria-describedby="describedBy"></textarea>
            </PrksField>
          </section>
          <section class="person-edit-section" aria-labelledby="person-edit-dates-heading">
            <h4 id="person-edit-dates-heading">{{ t('people.detail.dates') }}</h4>
            <div class="form-grid-2 form-grid-2--compact">
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.birthDate')" for-id="pd-birth-date">
                <input id="pd-birth-date" v-model="draft.birth_date" type="text" :placeholder="t('people.detail.datePlaceholder')" autocomplete="off"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.deathDate')" for-id="pd-death-date">
                <input id="pd-death-date" v-model="draft.death_date" type="text" :placeholder="t('people.detail.datePlaceholder')" autocomplete="off"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
            </div>
          </section>
          <section class="person-edit-section person-edit-groups" aria-labelledby="person-edit-groups-heading">
            <div class="person-edit-groups__header">
              <h4 id="person-edit-groups-heading">{{ t('people.detail.groups') }}</h4>
              <a href="#/people/groups" class="route-sidebar__link">
                <PrksIcon name="users" size="sm" />{{ t('people.detail.browseGroups') }}
              </a>
            </div>
            <div id="pd-group-chips" class="tag-cloud" aria-live="polite"></div>
            <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
              <div class="tag-add-shell__field">
                <span class="tag-add-shell__icon"><PrksIcon name="search" size="sm" /></span>
                <input
                  id="pd-group-search"
                  class="tag-add-shell__input"
                  type="text"
                  :placeholder="t('people.detail.groupSearch')"
                  autocomplete="off"
                  :aria-label="t('people.detail.groupSearchLabel')"
                  aria-describedby="pd-group-hint"
                />
                <PrksButton icon="plus" id="pd-group-add-btn" :aria-label="t('people.detail.addGroup')">
                  {{ t('people.detail.groupsAdd') }}
                </PrksButton>
              </div>
              <div id="pd-group-results" class="combobox-results combobox-results--tag-panel hidden"></div>
            </div>
            <I18nText tag="p" id="pd-group-hint" class="prks-field__help" keypath="people.detail.groupsHelp">
              <template #add><strong>{{ t('people.detail.groupsAdd') }}</strong></template>
            </I18nText>
          </section>
          <section class="person-edit-section" aria-labelledby="person-edit-portrait-heading">
            <h4 id="person-edit-portrait-heading">{{ t('people.detail.portrait') }}</h4>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.portraitUrl')" for-id="pd-image-url">
              <input id="pd-image-url" v-model="draft.image_url" type="url"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
          </section>
          <section class="person-edit-section" aria-labelledby="person-edit-references-heading">
            <h4 id="person-edit-references-heading">{{ t('people.detail.references') }}</h4>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.wikipedia')" for-id="pd-link-wikipedia">
              <input id="pd-link-wikipedia" v-model="draft.link_wikipedia" type="url"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.sep')" for-id="pd-link-stanford">
              <input id="pd-link-stanford" v-model="draft.link_stanford_encyclopedia" type="url"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.iep')" for-id="pd-link-iep">
              <input id="pd-link-iep" v-model="draft.link_iep" type="url"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.otherLinks')" for-id="pd-links-other">
              <textarea id="pd-links-other" v-model="draft.links_other" class="textarea-sm" :placeholder="t('people.detail.otherLinksPlaceholder')" :aria-labelledby="labelledBy" :aria-describedby="describedBy"></textarea>
            </PrksField>
          </section>
        </div>
        <PrksInlineMessage v-if="statusText && !missingName" tone="error" data-prks-role="person-save-status">{{ statusText }}</PrksInlineMessage>
        <div class="form-actions prks-form-actions--split person-edit-footer">
          <PrksButton icon="x" data-prks-person-cancel @click="onCancel">{{ t('common.action.cancel') }}</PrksButton>
          <PrksButton
            icon="check"
            id="pd-save-btn"
            variant="primary"
            :busy="actionBusy('save')"
            :disabled="actionBlocked('save')"
            :busy-label="t('common.status.saving')"
            @click="onSave"
          >
            {{ t('people.detail.saveProfile') }}
          </PrksButton>
        </div>
      </div>
      <div class="document-view document-view--person">
        <div class="doc-content person-profile">
          <div v-if="!showForm" class="person-profile__hero" :class="{ 'person-profile__hero--no-photo': !portraitSrc }">
            <div v-if="portraitSrc" class="person-profile__portrait">
              <div class="person-portrait-wrap">
                <img class="person-portrait" :src="portraitSrc" alt="" />
              </div>
            </div>
            <div class="person-profile__info">
              <div class="person-profile__summary">
                <p v-if="person.lifespan" class="person-profile__lifespan">{{ person.lifespan }}</p>
                <div v-if="person.aliases.length" class="person-profile__aliases">
                  <span class="person-card-label">{{ t('people.detail.alsoKnownAs') }}</span>
                  <span class="person-profile__alias-list">
                    <span v-for="alias in person.aliases" :key="alias" class="person-profile__alias-tag">{{ alias }}</span>
                  </span>
                </div>
                <p v-if="person.groups.length" class="meta-row person-profile__groups">
                  <a
                    v-for="group in person.groups"
                    :key="group.id"
                    class="tag"
                    data-prks-role="person-group-link"
                    :href="`#/people/groups/${encodeURIComponent(group.id)}`"
                  >{{ group.name }}</a>
                </p>
              </div>
              <section v-if="person.about" class="person-profile__about" aria-labelledby="person-profile-about-heading">
                <h3 id="person-profile-about-heading">{{ t('people.detail.aboutHeading') }}</h3>
                <p class="person-profile__about-text">{{ person.about }}</p>
              </section>
              <div v-if="person.links.length" class="person-external-links">
                <h4>{{ t('people.detail.references') }}</h4>
                <ul class="person-link-list">
                  <li v-for="link in person.links" :key="link.href">
                    <a :href="link.href" target="_blank" rel="noopener noreferrer">
                      <span>{{ link.label() }}</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                  </li>
                </ul>
              </div>
              <ProjectReferencesSection target-type="person" :target-id="person.id" />
            </div>
          </div>
          <section
            class="person-profile__works"
            :class="{ 'person-profile__works--editing': projection.worksEditing }"
            aria-labelledby="person-profile-works-heading"
          >
            <div class="person-profile__works-head">
              <h2 id="person-profile-works-heading" class="person-profile__works-title">{{ t('people.detail.linkedFiles') }}</h2>
              <span class="person-profile__works-count">{{ person.works.length }}</span>
              <PrksButton
                icon="link"
                :compact-label="t('people.linkFile')"
                v-if="!projection.worksEditing"
                size="sm"
                data-prks-role="person-mutation-control"
                @click="linkFile"
              />
              <PrksButton
                v-if="person.works.length || projection.worksEditing"
                size="sm"
                class="person-profile__works-action"
                :icon="projection.worksEditing ? 'check' : 'pencil'"
                :compact-label="projection.worksEditing ? undefined : t('people.detail.editRelationships')"
                :data-prks-role="projection.worksEditing ? undefined : 'person-mutation-control'"
                @click="onToggleWorks"
              >
                {{ t('common.action.done') }}
              </PrksButton>
              <div v-if="person.works.length" ref="modeHost"></div>
            </div>
            <PrksInlineMessage v-if="!person.works.length">{{ t('people.detail.noWorks') }}</PrksInlineMessage>
            <div
              v-if="person.works.length"
              ref="worksHost"
              class="person-profile__works-list"
              :class="worksLayout()"
            >
              <div
                v-for="work in person.works"
                :key="`${work.id}:${work.roleType}:${work.orderIndex}`"
                class="person-profile__work-card-wrap"
              >
                <PrksWorkCard
                  :work="personWorkAsCard(work)"
                  :options="workCardThumbOptions(projection.offlineCached, { subtitle: work.subtitle || undefined })"
                />
                <PrksButton
                  v-if="projection.worksEditing"
                  variant="ghost"
                  size="sm"
                  class="person-profile__card-unlink"
                  data-prks-role="person-mutation-control"
                  :aria-label="t('people.detail.unlink', { title: workCardTitle(work), role: roleLabel(work.roleType) })"
                  :busy="actionBusy(`unlink:${work.id}:${work.roleType}`)"
                  :disabled="actionBlocked(`unlink:${work.id}:${work.roleType}`)"
                  :busy-label="t('common.status.removing')"
                  @click="onUnlink(work.id, work.roleType, work.orderIndex, workCardTitle(work))"
                >
                  ×
                </PrksButton>
              </div>
            </div>
          </section>
        </div>
      </div>
    </template>
  </div>
</template>
