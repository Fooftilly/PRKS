<script setup lang="ts">
import { effectiveWorkBrowseRows } from '../../domain/effective-work-rows'
import { mapPlacesMerged } from '../pictures/map-places'
import { refreshProjects } from '../projects/records'
import { projectHref } from '../../routing/route-model'
/**
 * Merge this file into another (#1596). ModalHost renders it as the body of
 * the `#work-merge-modal` ModalDialog; Work detail's `Merge into…` opens it
 * through `window.prksOpenWorkMerge`; an imported upload's duplicate warning
 * opens it with the file to keep picked already.
 *
 * The user picks the file to keep, reads the server's preview, answers each
 * difference, and confirms. The merge carries the preview's plan token, so a
 * plan that changed since is refused and previewed again.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, useTemplateRef, watch } from 'vue'
import I18nText from '../../i18n/I18nText'
import { t } from '../../i18n'
import { workCardThumbUrl } from '../../components/work-card'
import MergePicture from '../merge-review/MergePicture.vue'
import MergeReviewPair from '../merge-review/MergeReviewPair.vue'
import { alikeMerged } from '../alike/added'
import { useMergeError } from '../merge-review/useMergeError'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { PrksApiError } from '../../api/http'
import { mergeRefused } from '../../api/merge-outcome'
import { newRequestId } from '../../api/request-id'
import {
  mergeRefusal,
  mergeWork,
  previewWorkMerge,
  readWorkFacts,
  WORK_FACTS_MAX,
  type MergeAnswer,
  type MergeWork,
  type WorkFacts,
  type WorkMergePreview,
} from '../../api/work-merge'
import { setFieldValue, fieldValue } from '../create-forms/dom'
import { useInlineCombobox } from '../create-forms/new-file/combobox'
import { keyIs, keyStarts, nameFilterKey, nameMatches, sameSpelling } from '../name-filter'
import {
  mergeAnswers,
  mergeDecisions,
  mergeRefusalMessage,
  mergeSummary,
  mergeVersionChoices,
  sourceHoldsMore,
  workAuthor,
  workContents,
  workDetail,
  type MergeOpener,
  type MergeOpening,
  type MergeWorkRow,
} from './model'

const MODAL_ID = 'work-merge-modal'
const SEARCH_ID = 'work-merge-target-search'
const RESULTS_ID = 'work-merge-target-results'

type WorkRow = MergeWorkRow

interface ListResult<T> {
  value?: T[] | null
}

type WorkMergeAttempt = { work_id: string, target_work_id: string, attempt_id: string }

interface MergeWindow {
  prksOfflineWorksBrowseFetch?: () => Promise<ListResult<WorkRow> | null>
  fetchWorks?: (options: { errorOwner: object }) => Promise<WorkRow[] | null>
  closeModals?: () => void
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null }) => void
  prksNavigate?: (hash: string, options?: { replace?: boolean, tabId?: string }) => void
  prksOfflineSettleMergedWork?: (result: { work_id: string, target_work_id: string }) => Promise<boolean>
  prksOfflineBeginMerge?: (attempt: WorkMergeAttempt) => Promise<boolean>
  prksOfflineAbandonMerge?: (attempt: WorkMergeAttempt) => Promise<void>
  prksOfflineCommitMerge?: (attempt: WorkMergeAttempt) => Promise<boolean>
  prksOfflineHoldMerge?: (attempt: WorkMergeAttempt) => Promise<boolean>
}

function runtime(): MergeWindow {
  return window as unknown as MergeWindow
}

const source = ref<{ id: string, title: string } | null>(null)
/** The file the dialog opened for. Swap can make it the one to keep. */
const subject = ref<{ id: string, title: string } | null>(null)
/** The file in the pane that opened the dialog, if there is one. */
const openWorkId = ref('')
const works = ref<WorkRow[]>([])
const listFailed = ref(false)
const retrying = ref(false)
const readStatus = computed(() => {
  if (!listFailed.value || preview.value || loading.value) return ''
  return retrying.value ? t('common.status.loading') : t('workMerge.listFailed')
})
const preview = ref<WorkMergePreview | null>(null)
const decisions = reactive<Record<string, MergeAnswer | undefined>>({})
const inherit = reactive<Record<string, boolean | undefined>>({})
const error = useMergeError(useTemplateRef<HTMLElement>('errorMessage'))
const notice = ref('')
/** The Research Project whose link notes refused the merge, while its error shows. */
const blockingProject = ref<{ id: string, owner: MergeOpener | null } | null>(null)
watch(error, () => (blockingProject.value = null), { flush: 'sync' })
const loading = ref(false)
const busy = ref(false)
/** Each opening's and each preview's number: a late answer changes nothing. */
let opening = 0
let request = 0
let pendingSource: { id: string, title: string } | null = null
let pendingTarget: { id: string, title?: string } | null = null
/** The picked target's focus must not open the result list over its preview. */
let quietFocus = false

let opener: MergeOpener | null = null
let pendingOpener: MergeOpener | null = null

/** Whether the opening tab moved on; the dialog then closes and sends nothing. */
function openerMovedOn(): boolean {
  if (!opener || opener.owns()) return false
  runtime().closeModals?.()
  return true
}

interface TargetOption {
  key: string
  label: string
  picture: string
  work: WorkRow
  /** The id tells it apart while nothing else does. */
  twin: boolean
  showId: boolean
}

const FACTS_PAUSE_MS = 150
const facts = reactive(new Map<string, WorkFacts>())
let factsTimer: ReturnType<typeof setTimeout> | undefined
let factsRead: AbortController | null = null

function forgetFacts(): void {
  clearTimeout(factsTimer)
  factsRead?.abort()
  facts.clear()
}

/** The list shows at once; what tells its files apart follows. Without an answer the list stays as it is. */
function readFacts(): void {
  clearTimeout(factsTimer)
  factsTimer = setTimeout(async () => {
    const wanted = targetRows.value.map(row => row.key).filter(id => !facts.has(id)).slice(0, WORK_FACTS_MAX)
    if (!wanted.length) return
    factsRead?.abort()
    const own = new AbortController()
    factsRead = own
    try {
      const found = await readWorkFacts(wanted, own.signal)
      if (factsRead === own) for (const one of found) facts.set(one.id, one)
    } catch { /* The title, author and year are there without it. */ }
  }, FACTS_PAUSE_MS)
}

function targetDetail(row: TargetOption): string {
  return workDetail(row.work, row.showId || (row.twin && !toldApart.value.has(row.key)), facts.get(row.key))
}

const targetRows = ref<TargetOption[]>([])

/** The files whose shown facts no other listed file has. */
const toldApart = computed(() => {
  const byFacts = new Map<string, string[]>()
  for (const { key, work } of targetRows.value) {
    const known = facts.get(key)
    if (!known) continue
    const shown = JSON.stringify([nameFilterKey(work.title || ''), workDetail(work, false, known), workContents(known)])
    byFacts.set(shown, [...(byFacts.get(shown) ?? []), key])
  }
  return new Set([...byFacts.values()].filter(keys => keys.length === 1).flat())
})

function renderTargets(): void {
  if (listFailed.value || retrying.value) return
  const query = fieldValue(SEARCH_ID)
  const needle = nameFilterKey(query)
  const idQuery = query.trim().toLowerCase()
  const spelled: WorkRow[] = []
  const exact: WorkRow[] = []
  const prefixes: WorkRow[] = []
  const titles: WorkRow[] = []
  const metadata: WorkRow[] = []
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const work of works.value) {
    if (String(work.id) === source.value?.id) continue
    const title = nameFilterKey(work.title || '')
    const id = String(work.id).toLowerCase()
    if (seen.has(title)) repeated.add(title)
    seen.add(title)
    if (!needle || id === idQuery || sameSpelling(work.title || '', query)) spelled.push(work)
    else if (keyIs(title, needle)) exact.push(work)
    else if (keyStarts(title, needle)) prefixes.push(work)
    else if (nameMatches(title, needle) || id.includes(idQuery)) titles.push(work)
    else if (nameMatches(workAuthor(work), needle) || String(work.year ?? '').includes(idQuery)) metadata.push(work)
  }
  // Keep the identifier visible for ambiguous titles, even if a twin falls outside the limit.
  targetRows.value = spelled.concat(exact, prefixes, titles, metadata).slice(0, 50).map((work) => {
    const key = String(work.id)
    const label = work.title || key
    return {
      key, label, work, picture: workCardThumbUrl(work),
      twin: repeated.has(nameFilterKey(work.title || '')), showId: !!needle && key.toLowerCase().includes(idQuery),
    }
  })
  targets.shown()
  readFacts()
}

const targets = useInlineCombobox(SEARCH_ID, RESULTS_ID, { onOpen: renderTargets })

function clearPreview(): void {
  request += 1
  preview.value = null
  loading.value = false
  for (const key of Object.keys(decisions)) delete decisions[key]
  for (const key of Object.keys(inherit)) delete inherit[key]
}

/** Until the answer is there, the file to remove is the one the dialog opened for. */
async function loadPreview(targetId: string, keepNotice = false, from = source.value): Promise<void> {
  if (!from || openerMovedOn()) return
  source.value = subject.value
  clearPreview()
  if (!keepNotice) notice.value = ''
  error.value = ''
  const mine = ++request
  loading.value = true
  try {
    const next = await previewWorkMerge(from.id, targetId)
    if (mine !== request) return
    source.value = from
    preview.value = next
  } catch (failure) {
    if (mine !== request) return
    error.value = mergeRefusalMessage(failure instanceof PrksApiError ? failure.code : null)
  } finally {
    if (mine === request) loading.value = false
  }
}

function onSearchFocus(): void {
  if (quietFocus) {
    quietFocus = false
    return
  }
  renderTargets()
}

function pickTarget(row: TargetOption): void {
  setFieldValue(SEARCH_ID, row.label)
  targets.hide()
  void loadPreview(row.key)
}

async function changeTarget(): Promise<void> {
  if (busy.value || !preview.value) return
  clearPreview()
  error.value = ''
  notice.value = ''
  source.value = subject.value
  setFieldValue(SEARCH_ID, '')
  quietFocus = false
  const mine = request
  await nextTick()
  if (mine === request && !openerMovedOn()) document.getElementById(SEARCH_ID)?.focus()
}

/** Keep the other file of the two. The server previews the merge again, because every answer changes. */
function swap(): void {
  const plan = preview.value
  if (busy.value || !plan) return
  void loadPreview(plan.source.id, false, { id: plan.target.id, title: plan.target.title })
}

function onSearchInput(): void {
  clearPreview()
  error.value = ''
  notice.value = ''
  renderTargets()
}

const decisionList = () => (preview.value ? mergeDecisions(preview.value) : [])
const versionList = () => (preview.value ? mergeVersionChoices(preview.value) : [])

/** A Work of the pair as the preview names it, with what the catalogue knows of it. */
function pairRow(work: MergeWork) {
  const row = works.value.find((candidate) => String(candidate.id) === work.id)
  return {
    id: work.id,
    title: work.title || work.id,
    detail: workDetail(row ?? { id: work.id }, false, work),
    contents: workContents(work),
    picture: row ? workCardThumbUrl(row) : '',
    here: work.id === openWorkId.value,
  }
}
const summary = () => (preview.value ? mergeSummary(preview.value) : [])

const pane = ref<HTMLElement | null>(null)
const unanswered = () => preview.value?.choices.filter(name => !decisions[name]) ?? []

function progress(): string {
  const plan = preview.value
  if (!plan || plan.blocked.length || !plan.choices.length) return ''
  return t('workMerge.progress', { done: plan.choices.length - unanswered().length, total: plan.choices.length })
}

function nextChoice(): void {
  const first = unanswered()[0]
  if (!first) return
  const fields = pane.value?.querySelectorAll<HTMLElement>('[data-merge-choice]')
  const group = Array.from(fields ?? []).find(el => el.dataset.mergeChoice === first)
  group?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
  group?.scrollIntoView?.({ block: 'start' })
}

function ready(): boolean {
  const plan = preview.value
  return !!plan && !plan.blocked.length && mergeAnswers(plan, decisions, inherit) !== null
}

async function onMerge(): Promise<void> {
  const plan = preview.value
  const from = source.value
  if (busy.value || !plan || !from) return
  const answers = mergeAnswers(plan, decisions, inherit)
  if (!answers || plan.blocked.length) {
    error.value = mergeRefusalMessage('MERGE_CHOICE_REQUIRED')
    return
  }
  if (openerMovedOn()) return
  const mine = opening
  const owner = opener
  const attempt: WorkMergeAttempt = { work_id: from.id, target_work_id: plan.target.id, attempt_id: newRequestId() }
  busy.value = true
  error.value = ''
  if (!await (runtime().prksOfflineBeginMerge?.(attempt) ?? Promise.resolve(true)).catch(() => false)) {
    if (mine === opening) {
      busy.value = false
      error.value = t('workMerge.offlineCopy')
    }
    return
  }
  const finished = async (merged: { work_id: string, target_work_id: string }, ours: boolean): Promise<void> => {
    alikeMerged(merged.work_id)
    // Both Works' cached snapshots and every collection that shows them are
    // stale now. The runtime keeps repairing them after this dialog is gone.
    await (ours ? runtime().prksOfflineCommitMerge?.(attempt) : runtime().prksOfflineSettleMergedWork?.(merged))
      ?.catch(() => false)
    // A pin of the source names the target now.
    void window.prksPins?.refresh()
    if (merged.work_id !== from.id || merged.target_work_id !== plan.target.id) return
    // Closing runs `closed()`, which starts a new opening: read it first.
    const current = mine === opening
    if (current) {
      busy.value = false
      runtime().closeModals?.()
    }
    // The source is gone, so a tab still showing it moves to the file kept
    // even if the dialog was closed meanwhile.
    if (owner ? !owner.owns() : !current) return
    runtime().prksNavigate?.(`#/works/${encodeURIComponent(merged.target_work_id)}`, {
      replace: true, ...(owner?.tabId ? { tabId: owner.tabId } : {}),
    })
  }
  try {
    await finished(await mergeWork(from.id, plan.target.id, plan.plan_token, answers, attempt.attempt_id), true)
  } catch (failure) {
    const code = failure instanceof PrksApiError ? failure.code : null
    const refused = mergeRefusal(failure)
    // A refusal changed nothing. Any other failure may follow a committed
    // merge whose answer was lost: the attempt is kept until that is known.
    if (mergeRefused(failure)) void runtime().prksOfflineAbandonMerge?.(attempt)
    else void runtime().prksOfflineHoldMerge?.(attempt).catch(() => false)
    if (code === 'WORK_MERGED' && refused.work_id && refused.target_work_id) {
      // A merge made by an earlier attempt or elsewhere: the cache is stale
      // either way. Only this exact pair finishes as a success.
      const merged = { work_id: refused.work_id, target_work_id: refused.target_work_id }
      await finished(merged, false)
      if (merged.work_id === from.id && merged.target_work_id === plan.target.id) return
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
      if (code === 'MERGE_CHOICE_REQUIRED') {
        for (const name of mergeRefusal(failure).choices) decisions[name] = undefined
      }
    }
  } finally {
    // A merge re-points Research Project links and can join their notes.
    void refreshProjects()
    mapPlacesMerged()
    if (mine === opening) busy.value = false
  }
}

async function listWorks(): Promise<WorkRow[] | null> {
  try {
    const rows = await acknowledgedWorks()
    if (!rows) return null
    return await effectiveWorkBrowseRows(rows)
  } catch {
    return null
  }
}

async function acknowledgedWorks(): Promise<WorkRow[] | null> {
  const w = runtime()
  try {
    const result = typeof w.prksOfflineWorksBrowseFetch === 'function' ? await w.prksOfflineWorksBrowseFetch() : null
    if (result && Array.isArray(result.value)) return result.value
  } catch {
    /* Fall back to the plain read below. */
  }
  // The classic reader also returns [] for an HTTP or transport failure.
  const errorOwner = {}
  const rows = await w.fetchWorks?.({ errorOwner })
  if (window.prksConsumeApiError?.(errorOwner)) return null
  return Array.isArray(rows) ? rows : null
}

async function retryList(event: MouseEvent): Promise<void> {
  if (retrying.value || !listFailed.value || openerMovedOn()) return
  const mine = opening
  const trigger = event.currentTarget
  retrying.value = true
  const list = await listWorks()
  if (mine !== opening || openerMovedOn()) return
  retrying.value = false
  listFailed.value = list === null
  works.value = list ?? []
  await nextTick()
  if (mine !== opening) return
  const field = document.getElementById(SEARCH_ID)
  if (document.activeElement === field) renderTargets()
  else if (document.activeElement === document.body || document.activeElement === trigger) {
    if (list) focusInitial()
    else if (trigger instanceof HTMLElement) trigger.focus()
  }
}

async function prepare(stillOpening: () => boolean): Promise<void> {
  opening += 1
  const mine = opening
  source.value = pendingSource
  subject.value = pendingSource
  const route = window.prksFocusedRouteRecord?.()
  openWorkId.value = route?.name === 'work' ? route.params?.workId ?? '' : ''
  forgetFacts()
  opener = pendingOpener
  const target = pendingTarget
  pendingSource = null
  pendingOpener = null
  pendingTarget = null
  quietFocus = false
  setFieldValue(SEARCH_ID, '')
  clearPreview()
  error.value = ''
  notice.value = ''
  busy.value = false
  targets.hideNow()
  works.value = []
  targetRows.value = []
  retrying.value = false
  listFailed.value = false
  const list = await listWorks()
  if (mine !== opening || !stillOpening()) return
  listFailed.value = list === null
  works.value = list ?? []
  if (!target || target.id === source.value?.id) return
  const row = works.value.find((work) => String(work.id) === target.id)
  setFieldValue(SEARCH_ID, String(row?.title || target.title || '') || target.id)
  quietFocus = true
  void loadPreview(target.id)
}

function focusInitial(): void {
  const el = document.getElementById(SEARCH_ID)
  if (el instanceof HTMLInputElement) el.focus({ preventScroll: true })
  quietFocus = false
}

function closed(): void {
  opening += 1
  clearPreview()
  forgetFacts()
}

/**
 * Opens the dialog for `work`, the file that goes away. `opener` is the tab
 * that asks: the preview and the merge are sent only while it still shows
 * what it showed then (the source, or the duplicate warning), and only that
 * tab is navigated to the file kept. `target` picks the file to keep and
 * previews it.
 */
function openFor(work: { id: string, title?: string }, options?: MergeOpening): void {
  pendingSource = { id: String(work.id), title: String(work.title || '') }
  pendingOpener = options?.opener ?? null
  pendingTarget = options?.target ? { id: String(options.target.id), title: options.target.title } : null
  runtime().openModal?.(MODAL_ID, options?.returnFocus === undefined ? undefined : { returnFocus: options.returnFocus })
}

onMounted(() => {
  window.prksOpenWorkMerge = openFor
})

onBeforeUnmount(() => {
  opening += 1
  forgetFacts()
  if (window.prksOpenWorkMerge === openFor) delete window.prksOpenWorkMerge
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
  <div ref="pane" class="form-pane prks-work-merge">
    <I18nText v-if="!preview" tag="p" class="modal-helper" keypath="workMerge.pickSource">
      <template #file><strong>{{ source?.title || t('workMerge.thisFile') }}</strong></template>
    </I18nText>
    <label v-show="!preview" for="work-merge-target-search">{{ t('workMerge.keep') }}</label>
    <div v-show="!preview" class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="work-merge-target-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('workMerge.search')"
          :aria-describedby="listFailed && !preview && !loading ? 'work-merge-read-error' : undefined"
          autocomplete="off"
          :readonly="busy"
          @focus="onSearchFocus"
          @input="onSearchInput"
          @blur="targets.onBlur"
        >
      </div>
      <div
        id="work-merge-target-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: targets.hidden.value, 'is-open': targets.open.value }"
      >
        <div v-if="!listFailed && targetRows.length === 0" class="result-item no-results">{{ t('workMerge.noResults') }}</div>
        <div
          v-for="row in targetRows"
          :key="row.key"
          class="result-item"
          :title="row.key"
          :data-work-id="row.key"
          @mousedown.left.prevent="pickTarget(row)"
        >
          <MergePicture :src="row.picture" />
          <span class="prks-work-merge__row">
            <span class="prks-work-merge__label">{{ row.label }}</span>
            <span class="prks-work-merge__detail">{{ targetDetail(row) }}</span>
            <span v-if="facts.has(row.key)" class="prks-work-merge__detail" data-merge-contents>{{ workContents(facts.get(row.key)!) }}</span>
          </span>
        </div>
      </div>
    </div>

    <p class="prks-sr-only" role="status">{{ readStatus }}</p>
    <div v-if="listFailed && !preview && !loading" class="prks-work-merge__retry">
      <PrksInlineMessage id="work-merge-read-error" tone="error">{{ readStatus }}</PrksInlineMessage>
      <PrksButton icon="rotate-ccw" data-prks-role="merge-retry" :busy="retrying" @click="retryList">
        {{ t('common.action.retry') }}
      </PrksButton>
    </div>
    <PrksInlineMessage v-if="loading">{{ t('workMerge.reading') }}</PrksInlineMessage>
    <PrksInlineMessage v-if="notice" tone="warning">{{ notice }}</PrksInlineMessage>

    <template v-if="preview">
      <MergeReviewPair
        data-prks-role="work-merge-pair"
        :search-id="SEARCH_ID"
        :target="pairRow(preview.target)"
        :source="pairRow(preview.source)"
        :busy="busy"
        swappable
        @change="changeTarget"
        @swap="swap"
      />
      <PrksInlineMessage v-if="sourceHoldsMore(preview)" data-merge-holds-more>{{ t('workMerge.holdsMore') }}</PrksInlineMessage>
      <ul class="prks-work-merge__summary" data-prks-role="work-merge-summary">
        <li v-for="line in summary()" :key="line">{{ line }}</li>
      </ul>
      <PrksInlineMessage v-for="reason in preview.blocked" :key="reason" tone="error" data-prks-role="work-merge-blocked">
        {{ reason === 'TOO_MANY_FILES' ? t('workMerge.tooManyFiles') : t('workMerge.blocked') }}
      </PrksInlineMessage>
      <fieldset
        v-for="decision in decisionList()"
        :key="decision.name"
        class="prks-work-merge__decision"
        :data-merge-choice="decision.name"
        :disabled="busy"
      >
        <legend class="prks-field__label">{{ decision.label }}</legend>
        <label v-for="option in decision.options" :key="option.value" class="prks-work-merge__option">
          <input
            v-model="decisions[decision.name]"
            type="radio"
            :name="`work-merge-${decision.name}`"
            :value="option.value"
          >
          <span>{{ option.label }}</span>
          <span v-if="option.detail" class="prks-work-merge__detail">{{ option.detail }}</span>
        </label>
        <details v-if="decision.compare" class="prks-work-merge__compare" data-merge-compare>
          <summary>{{ t('workMerge.compare') }}</summary>
          <div class="prks-work-merge__notes">
            <p class="prks-field__label">{{ t('workMerge.targetNotes') }}</p>
            <pre class="prks-work-merge__note" data-merge-note="target">{{ decision.compare.target }}</pre>
            <p class="prks-field__label">{{ t('workMerge.sourceNotes') }}</p>
            <pre class="prks-work-merge__note" data-merge-note="source">{{ decision.compare.source }}</pre>
          </div>
        </details>
      </fieldset>
      <fieldset
        v-for="group in versionList()"
        :key="group.manifestation_id"
        class="prks-work-merge__decision"
        :data-merge-version-group="group.manifestation_id"
        :disabled="busy"
      >
        <legend class="prks-field__label">{{ group.label }}</legend>
        <label v-for="version in group.choices" :key="version.choice" class="prks-work-merge__option">
          <input v-model="inherit[version.choice]" type="checkbox" :data-merge-version="version.choice">
          <span>{{ version.inherit }}</span>
          <span class="prks-work-merge__detail">{{ version.keep }}</span>
        </label>
      </fieldset>
    </template>

    <p
      id="work-merge-error"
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
      data-prks-role="work-merge-open-project"
      @click="openBlockingProject"
    >{{ t('workMerge.openProject') }}</PrksButton>
    <div v-show="preview" class="merge-review-actions">
      <span role="status">{{ progress() }}</span>
      <PrksButton v-if="progress() && unanswered().length" size="sm" :disabled="busy" @click="nextChoice">
        {{ t('workMerge.jump') }}
      </PrksButton>
      <PrksButton
        id="work-merge-confirm-btn"
        variant="danger"
        :busy="busy"
        :busy-label="t('workMerge.merging')"
        :disabled="!ready()"
        @click="onMerge"
      >{{ t('workMerge.merge') }}</PrksButton>
    </div>
  </div>
</template>
