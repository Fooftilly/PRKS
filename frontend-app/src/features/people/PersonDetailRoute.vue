<script lang="ts">
// Each workspace pane can mount a separate Vue root.
let fileFilterSequence = 0
</script>

<script setup lang="ts">
import { t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { revealAboveStickyActions } from '../../components/stickyActions'
import { roleLabel } from '../../domain/labels'
import { computed, inject, nextTick, onUpdated, ref, useId, watch } from 'vue'
import NoteMentionsSection from '../note-mentions/NoteMentionsSection.vue'
import OnMapsSection from '../pictures/OnMapsSection.vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PinButton from '../pins/PinButton.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { useFocusHold } from '../../components/focusHold'
import { nameFilterKey } from '../name-filter'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import PrksWorkSort from '../../components/PrksWorkSort.vue'
import { useWorkSort } from '../../components/work-sort'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import {
  workCardCollectionFingerprint,
  workCardMatchesFilter,
  workCardThumbOptions,
  workCardTitle,
  type PrksWorkCardWork,
} from '../../components/work-card'
import { peopleIntentsKey } from './intents'
import { usePeoplePendingAction } from './pending-action'
import { useConnected } from '../../components/use-connected'
import { readOnly } from '../library-role/role'
import type { StoredPortrait } from '../../api/person-portrait'
import PersonPortraitBox from './portrait/PersonPortraitBox.vue'
import { pastedPicture, portraitUrl, type PortraitChange } from './portrait/picture'
import { portraitFailure } from './portrait/store'
import { personWorkCredit, type PersonDetailProjection } from './projection'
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

const fileFilterId = `person-linked-files-${++fileFilterSequence}`
const fileQuery = ref('')
const fileFilterFocus = useFocusHold()
const filesHeading = ref<HTMLElement | null>(null)
const worksHost = ref<HTMLElement | null>(null)
const draft = ref<PersonFieldDraft>(emptyFields())
const fieldBaseline = ref<PersonFieldDraft>(emptyFields())
const groupBaseline = ref<string[]>([])
const status = ref<string | LiveText>('')
const lastNameRequired = () => t('people.detail.lastNameRequired')
const missingName = computed(() => status.value === lastNameRequired)
const statusText = computed(() => (typeof status.value === 'function' ? status.value() : status.value))
const invalidBirth = ref(false)
const invalidDeath = ref(false)

/** Same rule as the save: only a changed date must parse. */
function dateInvalid(field: 'birth_date' | 'death_date'): boolean {
  const value = draft.value[field]
  return value !== fieldBaseline.value[field] && window.parsePersonBirthDeathField?.(value) === null
}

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
  if (!current || props.projection.offlineCached || !(current.imageUrl || current.portrait)) return ''
  return portraitUrl(current.id, current.portrait)
})
const canAddPortrait = computed(() => !readOnly.value && !person.value?.imageUrl && !person.value?.portrait)
const connected = useConnected()
const portraitBox = ref<InstanceType<typeof PersonPortraitBox> | null>(null)
const portraitChange = ref<PortraitChange | null>(null)
const portraitError = ref<string | LiveText>('')
const portraitErrorText = computed(() => (typeof portraitError.value === 'function' ? portraitError.value() : portraitError.value))
/** What Save stored already, so the page is behind even when the rest is given up. */
const portraitStored = ref<StoredPortrait | null>(null)
/** The page shows a Person older than the stored one, so Cancel reads it again. */
let behind = false
/** The image URL that the chosen picture took the place of. */
let replacedUrl = ''
let focusPortrait = false
const askedForUrl = ref(false)
const urlShown = computed(() => askedForUrl.value || !!draft.value.image_url)
const editedPortraitSrc = computed(() => {
  const stored = portraitStored.value
  if (stored) return stored.portrait && !draft.value.image_url ? portraitUrl(stored.id, stored.portrait) : ''
  return draft.value.image_url === fieldBaseline.value.image_url ? portraitSrc.value : ''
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
    portraitChange.value = null
    portraitError.value = ''
    portraitStored.value = null
    behind = false
    askedForUrl.value = false
    invalidBirth.value = false
    invalidDeath.value = false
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
    if (invalidBirth.value) invalidBirth.value = dateInvalid('birth_date')
    if (invalidDeath.value) invalidDeath.value = dateInvalid('death_date')
    syncShared(fields, person.value.groups, false)
  },
  { deep: true },
)

watch(
  () => person.value?.id || '',
  (id, previous) => {
    if (!previous || id === previous) return
    fileQuery.value = ''
    resetPending()
  },
)

// A Person has a picture or an image URL, so the later choice takes the place of the other.
watch(portraitChange, (change) => {
  if (!editing.value || !person.value) return
  if (change?.kind !== 'picture') replacedUrl = ''
  if (change) {
    if (change.kind === 'picture') replacedUrl = draft.value.image_url || replacedUrl
    draft.value.image_url = ''
  }
  // Clearing the URL is the whole removal of a portrait that came from it.
  if (change?.kind === 'remove' && person.value.imageUrl && !portraitStored.value) portraitChange.value = null
  else intents?.markPortrait(props.projection.personId, !!change)
}, { flush: 'sync' })
watch(() => draft.value.image_url, (url) => {
  if (url) portraitChange.value = null
})

function addPortrait(): void {
  focusPortrait = true
  intents?.beginEdit(props.projection.personId)
}
watch(portraitBox, (box) => {
  if (!box || !focusPortrait) return
  focusPortrait = false
  box.focus()
}, { flush: 'post' })

function onPaste(event: ClipboardEvent): void {
  const file = pastedPicture(event)
  if (!file) return
  event.preventDefault()
  portraitBox.value?.take(file)
}

async function useImageUrl(): Promise<void> {
  askedForUrl.value = true
  await nextTick()
  editorEl.value?.querySelector<HTMLInputElement>('#pd-image-url')?.focus()
}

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
  const readAgain = behind
  behind = false
  intents?.cancelEdit(id)
  if (readAgain) void window.prksRepaintAfterUndo?.()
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
  invalidBirth.value = dateInvalid('birth_date')
  invalidDeath.value = dateInvalid('death_date')
  if (invalidBirth.value || invalidDeath.value) {
    await nextTick()
    if (!viewStill(identity)) return
    const date = editorEl.value?.querySelector<HTMLInputElement>(invalidBirth.value ? '#pd-birth-date' : '#pd-death-date')
    date?.focus({ preventScroll: true })
    date?.closest('.prks-field')?.scrollIntoView?.({ block: 'center' })
    return
  }
  const draftSnapshot = { ...draft.value }
  const baselineSnapshot = { ...fieldBaseline.value }
  const groups = intents.liveGroupIds(current.id)
  const baselineGroups = groupBaseline.value.slice()
  const session = identity.editSession
  const generation = identity.generation
  await withBusy('save', async () => {
    if (portraitChange.value) {
      let stored: StoredPortrait
      try {
        stored = await intents.savePortrait(current.id, portraitChange.value)
      } catch (error) {
        if (!viewStill(identity)) return
        behind = true
        portraitError.value = portraitFailure(error)
        return
      }
      if (!viewStill(identity)) return
      behind = true
      portraitChange.value = null
      portraitStored.value = stored
      fieldBaseline.value.image_url = baselineSnapshot.image_url = ''
    }
    const result = await intents.saveProfile(
      current.id,
      draftSnapshot,
      baselineSnapshot,
      groups,
      baselineGroups,
      session,
      generation,
      !!portraitStored.value,
    )
    if (!viewStill(identity) || !result) return
    if (!result.ok) status.value = result.message
    else status.value = ''
  })
}

const matchingFiles = computed(() => {
  const needle = nameFilterKey(fileQuery.value)
  if (!needle || !person.value) return null
  // A single Work can appear under several roles. Keep each relationship distinct.
  return new Set(person.value.works.filter(work => {
    return workCardMatchesFilter(personWorkAsCard(work), needle, [work.subtitle, work.roleType, roleLabel(work.roleType)])
  }))
})

function jumpToFiles(): void {
  filesHeading.value?.focus({ preventScroll: true })
  filesHeading.value?.scrollIntoView?.({ block: 'start' })
}

function openOnlyFile(): void {
  if (matchingFiles.value?.size !== 1) return
  worksHost.value?.querySelector<HTMLAnchorElement>('[data-file-match] .work-card__link')?.click()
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

async function onUnlink(workId: string, roleType: string): Promise<void> {
  const current = person.value
  const identity = viewIdentity()
  if (!current || !identity) return
  await withBusy(`unlink:${workId}:${roleType}`, async () => {
    await intents?.removeWorkRole(current.id, workId, roleType)
    if (!viewStill(identity)) return
  })
}

function unlinkLabel(work: PersonWorkItem): string {
  return t('people.detail.unlink', { title: workCardTitle(work), role: roleLabel(work.roleType) })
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
    duration_ms: work.durationMs,
    picture_count: work.pictureCount,
    copy_kind: work.copyKind,
    linked_authors: work.linkedAuthors,
    author_text: work.authorText,
    primary_author: work.primaryAuthor,
    primary_editor: work.primaryEditor,
    source_kind: work.sourceKind,
    source_url: work.sourceUrl,
    provider: work.provider,
    provider_id: work.providerId,
    created_at: work.createdAt,
    last_opened_at: work.lastOpenedAt,
    linked_people: work.linkedPeople,
  }
}

const personWorkKey = (work: PersonWorkItem): string => `${work.id}:${work.roleType}:${work.orderIndex}`
const sortedWorks = useWorkSort('person', computed(() => person.value?.works ?? []), personWorkAsCard)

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
    <PrksPageState v-if="unavailable" kind="unsaved" :reason="t('people.detail.unavailable')" />
    <PrksPageState
      v-else-if="notFound"
      kind="missing"
      :reason="t('people.detail.notFound')"
      record="person"
      :list="{ label: t('routes.people.title'), href: '#/people' }"
    />
    <template v-else-if="person">
      <div class="prks-page-header page-header page-header--split">
        <div class="prks-pin-title">
          <h1 class="prks-page-title">{{ displayName }}</h1>
          <PinButton type="person" :id="person.id" :title="displayName" />
        </div>
        <PrksButton
          v-if="!showForm && person.works.length"
          icon="files"
          class="person-files-jump"
          :title="t('people.detail.linkedFiles')"
          :aria-label="t('progress.files', { count: person.works.length })"
          @click="jumpToFiles"
        >{{ person.works.length }}</PrksButton>
      </div>
      <div v-if="showForm" ref="editorEl" class="doc-meta-card person-panel-edit" :data-person-edit-id="person.id" @focusin="revealAboveStickyActions" @paste="onPaste">
        <div class="card-heading-row card-heading-row--wrap">
          <h2>{{ t('people.detail.editProfile') }}</h2>
        </div>
        <div class="form-pane person-edit-form">
          <section class="person-edit-section" aria-labelledby="person-edit-identity-heading">
            <h3 id="person-edit-identity-heading">{{ t('people.detail.identity') }}</h3>
            <PersonPortraitBox
              ref="portraitBox"
              v-model="portraitChange"
              v-model:error="portraitError"
              input-id="pd-portrait"
              :src="editedPortraitSrc"
              :connected="connected"
              :saving="actionBusy('save')"
              @unreadable="draft.image_url = replacedUrl"
            >
              <PrksButton v-if="!urlShown" size="sm" variant="ghost" @click="useImageUrl">{{ t('people.portrait.useUrl') }}</PrksButton>
            </PersonPortraitBox>
            <PrksInlineMessage v-if="portraitErrorText" tone="error" data-prks-role="portrait-error">{{ portraitErrorText }}</PrksInlineMessage>
            <PrksField v-show="urlShown" v-slot="{ labelledBy, describedBy }" :label="t('people.detail.portraitUrl')" for-id="pd-image-url">
              <input id="pd-image-url" v-model="draft.image_url" type="url"  :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
            </PrksField>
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
            <h3 id="person-edit-biography-heading">{{ t('people.detail.biography') }}</h3>
            <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.about')" for-id="pd-about">
              <textarea id="pd-about" v-model="draft.about" class="textarea-sm" :aria-labelledby="labelledBy" :aria-describedby="describedBy"></textarea>
            </PrksField>
          </section>
          <section class="person-edit-section" aria-labelledby="person-edit-dates-heading">
            <h3 id="person-edit-dates-heading">{{ t('people.detail.dates') }}</h3>
            <div class="form-grid-2 form-grid-2--compact">
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.birthDate')" for-id="pd-birth-date" also-described-by="pd-date-help"
                :error="invalidBirth ? t('people.detail.birthInvalid') : null">
                <input id="pd-birth-date" v-model="draft.birth_date" type="text" :placeholder="t('people.detail.datePlaceholder')" autocomplete="off" :aria-invalid="invalidBirth || undefined" :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
              <PrksField v-slot="{ labelledBy, describedBy }" :label="t('people.detail.deathDate')" for-id="pd-death-date" also-described-by="pd-date-help"
                :error="invalidDeath ? t('people.detail.deathInvalid') : null">
                <input id="pd-death-date" v-model="draft.death_date" type="text" :placeholder="t('people.detail.datePlaceholder')" autocomplete="off" :aria-invalid="invalidDeath || undefined" :aria-labelledby="labelledBy" :aria-describedby="describedBy" />
              </PrksField>
            </div>
            <p id="pd-date-help" class="prks-field__help">{{ t('createForms.person.dateHelp') }}</p>
          </section>
          <section class="person-edit-section person-edit-groups" aria-labelledby="person-edit-groups-heading">
            <div class="person-edit-groups__header">
              <h3 id="person-edit-groups-heading">{{ t('people.detail.groups') }}</h3>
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
          <section class="person-edit-section" aria-labelledby="person-edit-references-heading">
            <h3 id="person-edit-references-heading">{{ t('people.detail.references') }}</h3>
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
        <div class="form-actions prks-form-actions--split person-edit-footer" data-prks-sticky-actions>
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
          <div v-if="!showForm" class="person-profile__hero" :class="{ 'person-profile__hero--no-photo': !portraitSrc && !canAddPortrait, 'person-profile__hero--add': canAddPortrait }">
            <div v-if="portraitSrc" class="person-profile__portrait">
              <div class="person-portrait-wrap">
                <img class="person-portrait" :src="portraitSrc" alt="" />
              </div>
            </div>
            <button v-else-if="canAddPortrait" type="button" class="person-portrait-add" data-prks-edit @click="addPortrait">
              <PrksIcon name="user" size="ribbon" />
              {{ t('people.portrait.add') }}
            </button>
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
                <h2 id="person-profile-about-heading">{{ t('people.detail.aboutHeading') }}</h2>
                <p class="person-profile__about-text">{{ person.about }}</p>
              </section>
              <div v-if="person.links.length" class="person-external-links">
                <h2>{{ t('people.detail.references') }}</h2>
                <ul class="person-link-list">
                  <li v-for="link in person.links" :key="link.href">
                    <a :href="link.href" target="_blank" rel="noopener noreferrer">
                      <span>{{ link.label() }}</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                  </li>
                </ul>
              </div>
              <NoteMentionsSection type="person" :id="person.id" :name="displayName" />
              <ProjectReferencesSection target-type="person" :target-id="person.id" />
              <OnMapsSection kind="person" :id="person.id" />
            </div>
          </div>
          <section
            class="person-profile__works"
            :class="{ 'person-profile__works--editing': projection.worksEditing }"
            aria-labelledby="person-profile-works-heading"
            v-on="fileFilterFocus.section"
          >
            <div class="person-profile__works-head">
              <h2 ref="filesHeading" tabindex="-1" id="person-profile-works-heading" class="person-profile__works-title">{{ t('people.detail.linkedFiles') }}</h2>
              <span class="person-profile__works-count">{{ person.works.length }}</span>
              <div class="person-files-controls">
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
                <PrksWorkSort list="person" :count="person.works.length" />
                <div v-if="person.works.length" ref="modeHost"></div>
              </div>
            </div>
            <PrksNameFilter
              v-if="person.works.length > 2 || fileQuery || fileFilterFocus.held.value"
              v-model="fileQuery"
              v-on="fileFilterFocus.filter"
              :input-id="fileFilterId"
              class="person-files-filter"
              :label="t('folders.library.searchFiles')"
              :placeholder="t('folders.library.searchFiles')"
              :maxlength="300"
              @submit="openOnlyFile"
            />
            <PrksScopeLine v-if="matchingFiles" :shown="matchingFiles.size" :total="person.works.length" :filter="true" />
            <PrksInlineMessage v-if="!person.works.length">{{ t('people.detail.noWorks') }}</PrksInlineMessage>
            <PrksInlineMessage v-else-if="matchingFiles?.size === 0">
              {{ t('folders.recent.noMatch') }}
            </PrksInlineMessage>
            <div
              v-if="person.works.length"
              ref="worksHost"
              class="person-profile__works-list"
              :class="worksLayout()"
            >
              <PrksWorkList
                v-slot="{ row: work }"
                :rows="sortedWorks"
                :matching="matchingFiles"
                :scope="`${person.id} ${fileQuery}`"
                :row-key="personWorkKey"
                :work-of="personWorkAsCard"
                :suppress-thumbs="projection.offlineCached"
              >
              <div
                :data-file-match="matchingFiles?.has(work) ? '' : undefined"
                class="person-profile__work-card-wrap"
              >
                <PrksWorkCard
                  :work="personWorkAsCard(work)"
                  :options="workCardThumbOptions(projection.offlineCached, { subtitle: work.subtitle || undefined, credit: personWorkCredit(work, person?.id ?? '') })"
                />
                <PrksIconButton
                  v-if="projection.worksEditing"
                  variant="ghost"
                  size="sm"
                  class="person-profile__card-unlink"
                  data-prks-role="person-mutation-control"
                  :label="unlinkLabel(work)"
                  :title="unlinkLabel(work)"
                  :busy="actionBusy(`unlink:${work.id}:${work.roleType}`)"
                  :disabled="actionBlocked(`unlink:${work.id}:${work.roleType}`)"
                  :busy-label="t('common.status.removing')"
                  @click="onUnlink(work.id, work.roleType)"
                >
                  <PrksIcon name="x" size="nav" />
                </PrksIconButton>
              </div>
              </PrksWorkList>
            </div>
          </section>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.person-profile__hero--add { grid-template-columns: 104px minmax(0, 1fr); }
.person-portrait-add {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-xs);
  width: 104px;
  height: 128px;
  padding: var(--space-xs);
  border: 1px dashed var(--border-strong);
  border-radius: 0;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.person-portrait-add:hover { color: var(--text-primary); background: var(--surface-muted); }
.person-portrait-add:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.person-files-jump { flex-shrink: 0; }
.person-files-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  margin-inline-start: auto;
}
.person-profile__works--editing .person-profile__work-card-wrap {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-xs);
  align-items: start;
}
.person-profile__works--editing .person-profile__card-unlink {
  position: static;
  box-shadow: none;
  height: auto;
  overflow-wrap: anywhere;
  white-space: normal;
}
@container collection (max-width: 30rem) {
  /* Prioritize the title, year and role above the phone keyboard during lookup. */
  .work-browse-collection--cards [data-file-match] :deep(.work-card__thumb) { display: none; }
  .work-browse-collection--cards [data-file-match] :deep(.work-card__body) {
    gap: var(--space-xs);
    padding: var(--space-sm);
  }
}
.person-profile__works-title { scroll-margin-top: 7rem; }
.person-files-filter {
  margin-bottom: var(--space-sm);
  max-width: 36rem;
}
.person-files-filter :deep(input) {
  min-width: 0;
  width: 100%;
}
@media (max-width: 48rem), (any-pointer: coarse) {
  .person-files-filter :deep(input), .person-files-filter :deep(button), .person-files-jump {
    min-height: 44px;
  }
  .person-files-filter :deep(input) { font-size: max(1rem, 16px); }
  .person-profile__works--editing .person-profile__card-unlink {
    width: 44px;
    min-height: 44px;
  }
}
</style>
