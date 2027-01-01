<script setup lang="ts">
import { mapPlacesMerged } from '../pictures/map-places'
import { refreshProjects } from '../projects/records'
import { projectHref } from '../../routing/route-model'
/**
 * Merge this Person into another (#807). ModalHost renders it as the body of
 * the `#person-merge-modal` ModalDialog; the Person profile's `Merge into…`
 * opens it through `window.prksOpenPersonMerge`.
 *
 * The user picks the Person to keep, reads the server's preview, and
 * confirms. The merge carries the preview's plan token, so a plan that
 * changed since is refused and previewed again.
 */
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import MergeReviewPair from '../merge-review/MergeReviewPair.vue'
import { useMergeError } from '../merge-review/useMergeError'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { PrksApiError } from '../../api/http'
import { mergeRefused } from '../../api/merge-outcome'
import { newRequestId } from '../../api/request-id'
import {
  mergePerson,
  personMergeRefusal,
  previewPersonMerge,
  type PersonMergePreview,
} from '../../api/person-merge'
import { setFieldValue, fieldValue } from '../create-forms/dom'
import { useInlineCombobox } from '../create-forms/new-file/combobox'
import { keyIs, keyStarts, nameFilterKey, nameMatches, sameSpelling } from '../name-filter'
import {
  fieldLabel,
  mergeRefusalMessage,
  mergeSummary,
  personDetail,
  personName,
  type PersonMergeOpener,
  type PersonMergeOpening,
  type PersonMergeRow,
} from './model'

const MODAL_ID = 'person-merge-modal'
const SEARCH_ID = 'person-merge-target-search'
const RESULTS_ID = 'person-merge-target-results'

type PersonMergeAttempt = { person_id: string, target_person_id: string, attempt_id: string }

interface MergeWindow {
  prksOfflinePeopleFetch?: () => Promise<{ value?: PersonMergeRow[] | null } | null>
  closeModals?: () => void
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null }) => void
  prksNavigate?: (hash: string, options?: { replace?: boolean, tabId?: string }) => void
  prksOfflineSettleMergedPerson?: (result: { person_id: string, target_person_id: string }) => Promise<boolean>
  prksOfflineBeginMerge?: (attempt: PersonMergeAttempt) => Promise<boolean>
  prksOfflineAbandonMerge?: (attempt: PersonMergeAttempt) => Promise<void>
  prksOfflineCommitMerge?: (attempt: PersonMergeAttempt) => Promise<boolean>
  prksOfflineHoldMerge?: (attempt: PersonMergeAttempt) => Promise<boolean>
}

function runtime(): MergeWindow {
  return window as unknown as MergeWindow
}

const source = ref<{ id: string, name: string } | null>(null)
const people = ref<PersonMergeRow[]>([])
const preview = ref<PersonMergePreview | null>(null)
const error = useMergeError(useTemplateRef<HTMLElement>('errorMessage'))
const notice = ref('')
/** The Research Project whose link notes refused the merge, while its error shows. */
const blockingProject = ref<{ id: string, owner: PersonMergeOpener | null } | null>(null)
watch(error, () => (blockingProject.value = null), { flush: 'sync' })
const loading = ref(false)
const busy = ref(false)
const peopleFailed = ref(false)
/** Each opening's and each preview's number: a late answer changes nothing. */
let opening = 0
let request = 0
let pendingSource: { id: string, name: string } | null = null
let opener: PersonMergeOpener | null = null
let pendingOpener: PersonMergeOpener | null = null

/** Whether the opening tab moved on; the dialog then closes and sends nothing. */
function openerMovedOn(): boolean {
  if (!opener || opener.owns()) return false
  runtime().closeModals?.()
  return true
}

interface TargetOption {
  key: string
  label: string
  detail: string
}

const targetRows = ref<TargetOption[]>([])

function renderTargets(): void {
  if (busy.value) return
  const query = fieldValue(SEARCH_ID)
  const needle = nameFilterKey(query)
  const idQuery = query.trim().toLowerCase()
  // Rank before limiting, preserving directory order within each group.
  const spelled: PersonMergeRow[] = []
  const exact: PersonMergeRow[] = []
  const aliases: PersonMergeRow[] = []
  const prefixes: PersonMergeRow[] = []
  const others: PersonMergeRow[] = []
  for (const row of people.value) {
    if (row.id === source.value?.id) continue
    const name = nameFilterKey(personName(row))
    const id = row.id.toLowerCase()
    const alternates = (row.aliases || '').split(',').map(nameFilterKey).filter(Boolean)
    if (!needle || id === idQuery || sameSpelling(personName(row), query)) spelled.push(row)
    else if (keyIs(name, needle)) exact.push(row)
    else if (alternates.some(alias => keyIs(alias, needle))) aliases.push(row)
    else if (keyStarts(name, needle)) prefixes.push(row)
    else if ([name, ...alternates].some(text => nameMatches(text, needle)) || id.includes(idQuery)) others.push(row)
  }
  targetRows.value = spelled.concat(exact, aliases, prefixes, others).slice(0, 50)
    .map((row) => ({ key: row.id, label: personName(row) || row.id, detail: personDetail(row) }))
  targets.shown()
}

const targets = useInlineCombobox(SEARCH_ID, RESULTS_ID, { onOpen: renderTargets })

function clearPreview(): void {
  request += 1
  preview.value = null
  loading.value = false
}

async function loadPreview(targetId: string, keepNotice = false): Promise<void> {
  const from = source.value
  if (!from || openerMovedOn()) return
  clearPreview()
  if (!keepNotice) notice.value = ''
  error.value = ''
  const mine = ++request
  loading.value = true
  try {
    const next = await previewPersonMerge(from.id, targetId)
    if (mine !== request) return
    preview.value = next
  } catch (failure) {
    if (mine !== request) return
    error.value = mergeRefusalMessage(failure instanceof PrksApiError ? failure.code : null)
  } finally {
    if (mine === request) loading.value = false
  }
}

function pickTarget(row: TargetOption): void {
  if (busy.value) return
  setFieldValue(SEARCH_ID, row.label)
  targets.hide()
  void loadPreview(row.key)
}

async function changeTarget(): Promise<void> {
  if (busy.value || !preview.value) return
  clearPreview()
  error.value = ''
  notice.value = ''
  setFieldValue(SEARCH_ID, '')
  const mine = request
  await nextTick()
  if (mine === request && !openerMovedOn()) document.getElementById(SEARCH_ID)?.focus()
}

function onSearchInput(): void {
  if (busy.value) return
  clearPreview()
  error.value = ''
  notice.value = ''
  renderTargets()
}

function pairRow(person: PersonMergePreview['source']): { title: string, detail: string } {
  const aliases = person.aliases ? t('personMerge.aliases', { aliases: person.aliases }) : ''
  const sameName = preview.value?.source.name === preview.value?.target.name
  return {
    title: person.name || person.id,
    detail: [aliases, sameName && person.name ? person.id : ''].filter(Boolean).join(' · '),
  }
}

const summary = () => (preview.value ? mergeSummary(preview.value) : [])

async function onMerge(): Promise<void> {
  const plan = preview.value
  const from = source.value
  if (busy.value || !plan || !from) return
  if (openerMovedOn()) return
  const mine = opening
  const owner = opener
  const attempt: PersonMergeAttempt = {
    person_id: from.id, target_person_id: plan.target.id, attempt_id: newRequestId(),
  }
  busy.value = true
  targets.hideNow()
  error.value = ''
  if (!await (runtime().prksOfflineBeginMerge?.(attempt) ?? Promise.resolve(true)).catch(() => false)) {
    if (mine === opening) {
      busy.value = false
      error.value = t('personMerge.offlineCopy')
    }
    return
  }
  const finished = async (merged: { person_id: string, target_person_id: string }, ours: boolean): Promise<void> => {
    await (ours ? runtime().prksOfflineCommitMerge?.(attempt) : runtime().prksOfflineSettleMergedPerson?.(merged))
      ?.catch(() => false)
    // A pin of the source names the target now.
    void window.prksPins?.refresh()
    if (merged.person_id !== from.id || merged.target_person_id !== plan.target.id) return
    // Closing runs `closed()`, which starts a new opening: read it first.
    const current = mine === opening
    if (current) {
      busy.value = false
      runtime().closeModals?.()
    }
    // The source is gone, so a tab still showing it moves to the Person kept
    // even if the dialog was closed meanwhile.
    if (owner ? !owner.owns() : !current) return
    runtime().prksNavigate?.(`#/people/${encodeURIComponent(merged.target_person_id)}`, {
      replace: true, ...(owner?.tabId ? { tabId: owner.tabId } : {}),
    })
  }
  try {
    await finished(await mergePerson(from.id, plan.target.id, plan.plan_token, attempt.attempt_id), true)
  } catch (failure) {
    const code = failure instanceof PrksApiError ? failure.code : null
    const refused = personMergeRefusal(failure)
    // A refusal changed nothing. Any other failure may follow a committed
    // merge whose answer was lost: the attempt is kept until that is known.
    if (mergeRefused(failure)) void runtime().prksOfflineAbandonMerge?.(attempt)
    else void runtime().prksOfflineHoldMerge?.(attempt).catch(() => false)
    if (code === 'PERSON_MERGED' && refused.person_id && refused.target_person_id) {
      // A merge made by an earlier attempt or elsewhere: the cache is stale
      // either way. Only this exact pair finishes as a success.
      const merged = { person_id: refused.person_id, target_person_id: refused.target_person_id }
      await finished(merged, false)
      if (merged.person_id === from.id && merged.target_person_id === plan.target.id) return
    }
    if (mine !== opening) return
    if (code === 'MERGE_PLAN_CHANGED') {
      notice.value = mergeRefusalMessage(code)
      await loadPreview(plan.target.id, true)
    } else {
      error.value = mergeRefusalMessage(code)
      if (code === 'MERGE_LINK_NOTE_TOO_LONG' && refused.project_id) {
        blockingProject.value = { id: refused.project_id, owner }
      }
    }
  } finally {
    // A merge re-points Research Project links and can join their notes.
    void refreshProjects()
    mapPlacesMerged()
    if (mine === opening) busy.value = false
  }
}

async function listPeople(): Promise<PersonMergeRow[] | null> {
  try {
    const result = await runtime().prksOfflinePeopleFetch?.()
    if (!result || !Array.isArray(result.value)) return null
    return result.value.filter((row) => row && typeof row.id === 'string')
  } catch {
    return null
  }
}

async function prepare(stillOpening: () => boolean): Promise<void> {
  opening += 1
  source.value = pendingSource
  opener = pendingOpener
  pendingSource = null
  pendingOpener = null
  setFieldValue(SEARCH_ID, '')
  clearPreview()
  error.value = ''
  notice.value = ''
  busy.value = false
  targets.hideNow()
  stillShown = stillOpening
  await loadPeople()
}

let stillShown: () => boolean = () => false

async function loadPeople(): Promise<void> {
  const mine = opening
  peopleFailed.value = false
  const list = await listPeople()
  if (mine !== opening || !stillShown()) return
  people.value = list || []
  peopleFailed.value = !list
}

function focusInitial(): void {
  const el = document.getElementById(SEARCH_ID)
  if (el instanceof HTMLInputElement) el.focus({ preventScroll: true })
}

function closed(): void {
  opening += 1
  clearPreview()
}

/**
 * Opens the dialog for `person`, the one that goes away. `opener` is the tab
 * that asks: the preview and the merge are sent only while it still shows
 * that Person, and only that tab is navigated to the Person kept.
 */
function openFor(person: { id: string, name?: string }, options?: PersonMergeOpening): void {
  pendingSource = { id: String(person.id), name: String(person.name || '') }
  pendingOpener = options?.opener ?? null
  runtime().openModal?.(MODAL_ID, options?.returnFocus === undefined ? undefined : { returnFocus: options.returnFocus })
}

onMounted(() => {
  window.prksOpenPersonMerge = openFor
})

onBeforeUnmount(() => {
  if (window.prksOpenPersonMerge === openFor) delete window.prksOpenPersonMerge
})

useDialogLifecycle({
  opened: (current) => prepare(current.isCurrent),
  focusInitial,
  closed,
  dismissInnerLayer: () => targets.close(),
})

function openBlockingProject(): void {
  const project = blockingProject.value
  if (!project) return
  runtime().closeModals?.()
  const { owner } = project
  if (owner && !owner.owns()) return
  runtime().prksNavigate?.(projectHref(project.id), owner?.tabId ? { tabId: owner.tabId } : {})
}

defineExpose({ openFor, prepare, loadPreview })
</script>

<template>
  <div class="form-pane prks-work-merge">
    <I18nText v-if="!preview" tag="p" class="modal-helper" keypath="personMerge.pickSource">
      <template #person><strong>{{ source?.name || t('personMerge.thisPerson') }}</strong></template>
    </I18nText>
    <label v-show="!preview" for="person-merge-target-search">{{ t('personMerge.keep') }}</label>
    <div v-show="!preview" class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="person-merge-target-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('personMerge.search')"
          autocomplete="off"
          :readonly="busy"
          @focus="renderTargets"
          @input="onSearchInput"
          @blur="targets.onBlur"
        >
      </div>
      <div
        id="person-merge-target-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: targets.hidden.value, 'is-open': targets.open.value }"
      >
        <div v-if="peopleFailed" class="result-item no-results">{{ t('personMerge.listFailed') }}</div>
        <div v-else-if="targetRows.length === 0" class="result-item no-results">{{ t('common.noResults') }}</div>
        <div
          v-for="row in targetRows"
          :key="row.key"
          class="result-item person-merge-option"
          :data-person-id="row.key"
          @mousedown.left.prevent="pickTarget(row)"
        >
          <span class="prks-work-merge__label">{{ row.label }}</span>
          <span class="prks-work-merge__detail">{{ row.detail }}</span>
        </div>
      </div>
    </div>

    <PrksInlineMessage v-if="peopleFailed" tone="error" data-prks-role="person-merge-people-error">
      {{ t('personMerge.loadFailed') }}
      <PrksButton variant="secondary" size="sm" @click="loadPeople">{{ t('personMerge.tryAgain') }}</PrksButton>
    </PrksInlineMessage>
    <PrksInlineMessage v-if="loading">{{ t('personMerge.reading') }}</PrksInlineMessage>
    <PrksInlineMessage v-if="notice" tone="warning">{{ notice }}</PrksInlineMessage>

    <template v-if="preview">
      <MergeReviewPair
        data-prks-role="person-merge-pair"
        :search-id="SEARCH_ID"
        :target="pairRow(preview.target)"
        :source="pairRow(preview.source)"
        :busy="busy"
        @change="changeTarget"
      />
      <div v-for="entry in preview.fields.dropped" :key="entry.field" class="merge-value-review" :data-merge-field="entry.field">
        <strong>{{ fieldLabel(entry.field) }}</strong>
        <div><span>{{ t('personMerge.keptValue') }}</span>{{ entry.kept }}</div>
        <div><span>{{ t('personMerge.droppedValue') }}</span>{{ entry.value }}</div>
      </div>
      <ul class="prks-work-merge__summary" data-prks-role="person-merge-summary">
        <li v-for="line in summary()" :key="line">{{ line }}</li>
      </ul>
    </template>

    <p
      id="person-merge-error"
      ref="errorMessage"
      tabindex="-1"
      class="folder-field-error"
      :class="{ hidden: !error }"
      role="alert"
    >{{ error }}</p>
    <PrksButton
      v-if="error && blockingProject"
      variant="secondary"
      size="sm"
      data-prks-role="person-merge-open-project"
      @click="openBlockingProject"
    >{{ t('personMerge.openProject') }}</PrksButton>
    <div v-show="preview" class="merge-review-actions">
      <PrksButton
        id="person-merge-confirm-btn"
        variant="danger"
        :busy="busy"
        :busy-label="t('personMerge.merging')"
        :disabled="!preview"
        @click="onMerge"
      >{{ t('personMerge.merge') }}</PrksButton>
    </div>
  </div>
</template>

<style scoped>
.prks-work-merge .person-merge-option {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: stretch;
  gap: 2px;
  overflow-wrap: anywhere;
}

@media (max-width: 900px), (any-pointer: coarse) {
  .prks-work-merge .person-merge-option {
    min-height: 44px;
  }
}

.person-merge-option .prks-work-merge__label {
  font-weight: var(--weight-semibold);
}
</style>
