<script setup lang="ts">
import { useCopyFeedback } from '../copy-feedback'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PassageQuote from './PassageQuote.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksButton from '../../components/PrksButton.vue'
import { useFocusHold } from '../../components/focusHold'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import type { ProjectReference } from '../../api/projects'
import { passageLabel, passagePlace } from '../projects/picker'
import { countLinkingProjects, moveLinksToCorrection, passageLinks, projectActionMessage } from '../projects/records'
import { useConnected } from '../../components/use-connected'
import { linkRoleLabel } from '../projects/view'
import { currentReference, excerpt, pageReference, passageName, refusalMessage, titleTooLong, type PassageRow } from './model'
import {
  type TitleDraft,
  cancelRegion,
  captureRegion,
  correctionOf,
  deletePassage,
  discardRefused,
  heldTitleDraft,
  holdStrandedTitles,
  holdTitleDraft,
  keepShown,
  panelShows,
  readWorkPassages,
  refusedOf,
  runningTitleSave,
  saveTitleOfPane,
  setCorrection,
  settleTitleDraft,
  showPage,
  strandedTitles,
  unsettledOf,
  watchQueue,
  watchSources,
  type RefusedCapture,
  type TitleBase,
} from './records'

/**
 * "Passages" in the Work panel: the Passages on the Work's files and the
 * captures that wait for the server.
 */
const props = defineProps<{
  workId: string
  ownerTabId: string
  ownerGeneration: number
  /** The file the owning pane's reader shows: a Passage can be captured on it and its pages shown. Empty for a source without a PDF or an e-book. */
  fileAssetId: string
  /** The file is an e-book. */
  book?: boolean
  workTitle?: string
}>()

const rows = ref<PassageRow[]>([])
const filter = ref('')
const unread = ref(false)
const refused = ref<RefusedCapture[]>([])
/** The Passage that the reader's next capture corrects. The reader owns it. */
const correcting = ref('')
const picking = ref(false)
/* The reader waits for the rectangle: once it is picked, the text prompt owns the capture. */
const selecting = ref(false)
const regionFailure = ref('')
const { result: copiedRefused, message: refusedCopyMessage, copyText: copyQuote, clear: clearQuote } =
  useCopyFeedback(() => t('passages.refused.copied'), () => t('passages.refused.notCopied'))
const queueUnread = ref(false)
const editing = ref<string | null>(null)
const draft = ref('')
// A Passage can have several actions. A row id alone cannot identify the one in flight.
type PassageAction = 'save' | 'discard' | 'read' | 'move' | 'check' | 'delete'
const pending = ref<{ id: string; action: PassageAction } | null>(null)
const busy = computed(() => pending.value?.id ?? null)

function running(id: string, action: PassageAction): boolean {
  return pending.value?.id === id && pending.value.action === action
}

function progressOf(id: string): string {
  if (running(id, 'read')) return t('passages.moveLinks.reading')
  if (running(id, 'check')) return t('passages.checking')
  if (running(id, 'delete')) return t('passages.deleting')
  return ''
}

const failure = ref<{ id: string; message: string } | null>(null)
const titleField = ref<HTMLInputElement[]>([])
/** The links of a corrected Passage that the researcher chooses to move to a correction. */
const moving = ref<{ id: string; links: ProjectReference[]; chosen: string[]; to: string } | null>(null)
const moved = ref<{ id: string; message: string } | null>(null)
const stranded = ref<TitleDraft[]>([])
const { result: copied, message: titleCopyMessage, copyText, clear: clearTitle } = useCopyFeedback()

let held: PassageRow[] | null = null
let waiting: string[] = []
let reads = 0
/** A whole read is due until one shows: a later queue change must not replace it with the held list. */
let owed = true
let stop: (() => void) | null = null
let mounted = true
let base: TitleBase | null = null

function keepDraft(): void {
  const passageId = editing.value
  holdTitleDraft(props.ownerTabId, props.ownerGeneration,
    passageId && base ? { workId: props.workId, passageId, value: draft.value, base } : null)
}

function resumeDraft(): void {
  stranded.value = strandedTitles(props.ownerTabId, props.ownerGeneration, props.workId)
  const held = heldTitleDraft(props.ownerTabId, props.ownerGeneration, props.workId)
  if (!held) return
  editing.value = held.passageId
  draft.value = held.value
  base = held.base
  const running = runningTitleSave(props.ownerTabId, props.ownerGeneration, held.passageId)
  if (running) void settleSave(running.draft, running.done)
}

watch([editing, draft], keepDraft)
watch(stranded, (drafts) => holdStrandedTitles(props.ownerTabId, props.ownerGeneration, props.workId, drafts))

/** A changed title whose Passage left the list stays until the user discards it. */
function closeGoneEditor(): void {
  const passageId = editing.value
  if (passageId && base && draft.value !== base.title) {
    stranded.value = [...stranded.value, { workId: props.workId, passageId, value: draft.value, base }]
  }
  editing.value = null
}

/** A dialog or an editor that outlives the panel's Work must not write. */
function owned(workId: string): boolean {
  return mounted && workId === props.workId && panelShows(props.ownerTabId, props.ownerGeneration, workId)
}

/** Reads the list again when it was never read or when the server answered one of the Work's operations. */
async function refresh(full: boolean): Promise<void> {
  if (full) owed = true
  const mine = ++reads
  const workId = props.workId
  let whole = owed || held === null
  let answer = await readWorkPassages(workId, whole ? undefined : (held ?? undefined))
  if (mine !== reads) return
  if (!whole && answer.queueRead) {
    const now = unsettledOf(answer.operations, workId)
    if (waiting.some((id) => !now.includes(id))) {
      owed = true
      whole = true
      answer = await readWorkPassages(workId)
      if (mine !== reads) return
    }
  }
  if (answer.unread && held !== null) {
    // A failed read proves nothing about the list: keep the last one under the current queue.
    const kept = await readWorkPassages(workId, held)
    if (mine !== reads) return
    if (kept.queueRead) answer = { ...kept, rows: keepShown(rows.value, kept.rows, kept.operations, workId), unread: true }
  }
  queueUnread.value = !answer.queueRead
  if (!answer.queueRead) {
    // Without the queue the overlay is unknown: keep what is shown; the next queue change reads again.
    if (held === null && rows.value.length === 0) {
      rows.value = answer.rows
      unread.value = answer.unread
    }
    return
  }
  if (whole && !answer.unread) owed = false
  held = answer.read
  waiting = unsettledOf(answer.operations, workId)
  rows.value = answer.rows
  unread.value = answer.unread
  refused.value = refusedOf(answer.operations, workId)
  let target = correctionOf(props.ownerTabId, props.ownerGeneration, workId)
  // The row holds the only Cancel: a correction of a Passage that left the list could not be ended.
  if (target && !answer.unread && !answer.rows.some((row) => row.id === target)) {
    setCorrection(props.ownerTabId, props.ownerGeneration, workId, props.fileAssetId, null)
    target = correctionOf(props.ownerTabId, props.ownerGeneration, workId)
  }
  correcting.value = target
  if (editing.value && !answer.unread && !answer.rows.some((row) => row.id === editing.value)) closeGoneEditor()
  if (moving.value && !answer.unread && !answer.rows.some((row) => row.id === moving.value?.id)) moving.value = null
}

// Changes made elsewhere during an outage reach this page only through a new read.
useConnected(() => void refresh(true))

onMounted(() => {
  resumeDraft()
  const stopQueue = watchQueue((answered) => void refresh(answered))
  const stopSources = watchSources(() => props.workId, () => void refresh(true))
  stop = () => {
    stopQueue()
    stopSources()
  }
  void refresh(true)
})

watch(
  () => props.workId,
  () => {
    held = null
    waiting = []
    rows.value = []
    filter.value = ''
    refused.value = []
    correcting.value = ''
    clearQuote()
    clearTitle()
    queueUnread.value = false
    editing.value = null
    stranded.value = []
    failure.value = null
    moving.value = null
    moved.value = null
    void refresh(true)
  },
)

onBeforeUnmount(() => {
  mounted = false
  reads += 1
  stop?.()
})

const visible = computed(
  () => rows.value.length > 0 || refused.value.length > 0 || stranded.value.length > 0 || props.fileAssetId !== '',
)
const headingId = computed(() => `prks-work-passages-h-${props.ownerTabId}`)

// Search only the rows already read for this Work. Keep open edits and decisions
// mounted even if a new query (or a refreshed title) stops matching them.
const query = computed(() => filter.value.trim().replace(/\s+/g, ' '))
const findFocus = useFocusHold()
// An outcome shown under one search stays until the next one; a lookup that ends later still shows its outcome.
watch(query, () => {
  moved.value = null
  failure.value = null
})
const pattern = computed(() => query.value
  ? new RegExp(query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  : null)
const matches = computed(() => {
  const find = pattern.value
  // pageReference names no label when one end of the capture has none, so the raw labels are searched too.
  return new Set(rows.value.filter(row => !find || [
    row.title, row.quote, row.page_label_start, row.page_label_end, pageReference(row), currentReference(row),
  ].some(value => find.test(value.replace(/\s+/g, ' ')))).map(row => row.id))
})
const shownRows = computed(() => !pattern.value ? rows.value : rows.value.filter(row =>
  matches.value.has(row.id) || row.id === editing.value || row.id === correcting.value ||
  row.id === moving.value?.id || row.id === busy.value || row.id === failure.value?.id || row.id === moved.value?.id,
))

/** Enter shows the page of the one matching Passage, as other finders open their one match. */
function openOnlyMatch(): void {
  if (matches.value.size !== 1) return
  const row = rows.value.find(item => matches.value.has(item.id))
  if (row && row.asset_id === props.fileAssetId && row.source_state === 'current') goTo(row)
}

function meta(row: PassageRow): string {
  const parts: string[] = []
  const now = currentReference(row)
  if (now) parts.push(now)
  if (row.capture_method === 'transcription') parts.push(t('passages.transcription'))
  if (row.source_state === 'replaced') parts.push(t('passages.replaced'))
  if (row.corrects_passage_id) parts.push(t('passages.corrects'))
  if (row.corrected_by?.length) parts.push(t('passages.corrected'))
  if (row.pending) parts.push(t('passages.waiting'))
  return parts.length ? ' · ' + parts.join(' · ') : ''
}

async function pickRegion(): Promise<void> {
  if (picking.value) return
  picking.value = true
  selecting.value = true
  regionFailure.value = ''
  try {
    const outcome = await captureRegion(props.ownerTabId, props.ownerGeneration, props.workId, props.fileAssetId, () => {
      selecting.value = false
    })
    if (mounted && outcome === 'unavailable') regionFailure.value = t('passages.notShown')
  } finally {
    picking.value = false
    selecting.value = false
  }
}

function reason(capture: RefusedCapture): string {
  if (capture.code === 'SOURCE_CHANGED') return t('passages.refused.sourceChanged')
  if (capture.code === 'ANNOTATION_NOT_FOUND') return t('passages.refused.annotationGone')
  if (capture.code === 'PAGE_OUT_OF_RANGE') return t('passages.refused.pageGone')
  if (capture.code.startsWith('SOURCE_')) return t('passages.refused.sourceGone')
  return t('passages.refused.other')
}

async function copyRefused(capture: RefusedCapture): Promise<void> {
  await copyQuote(capture.opId, capture.quote)
}

async function discard(capture: RefusedCapture): Promise<void> {
  if (busy.value || !window.prksConfirmDestructive) return
  const workId = props.workId
  const confirmed = await window.prksConfirmDestructive({
    title: t('passages.refused.discardDialog.title'),
    message: t('passages.refused.discardDialog.message', { quote: excerpt(capture.quote, 120) }),
    confirmLabel: t('passages.refused.discardDialog.confirm'),
  })
  if (!confirmed || busy.value || !owned(workId)) return
  pending.value = { id: capture.opId, action: 'discard' }
  failure.value = null
  try {
    await discardRefused(capture)
  } catch (error) {
    // `not_conflict`: the capture left the queue in another tab, and the read below shows that.
    if ((error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode !== 'not_conflict' && owned(workId)) {
      failure.value = { id: capture.opId, message: t('passages.refused.notDiscarded') }
    }
  } finally {
    pending.value = null
  }
  if (owned(workId)) await refresh(false)
}

function goTo(row: PassageRow): void {
  const shown = showPage(props.ownerTabId, props.ownerGeneration, props.workId, row)
  failure.value = shown ? null : { id: row.id, message: t('passages.notShown') }
}

function correct(row: PassageRow | null, target: PassageRow): void {
  if (busy.value) return
  const held = setCorrection(props.ownerTabId, props.ownerGeneration, props.workId, target.asset_id, row)
  correcting.value = correctionOf(props.ownerTabId, props.ownerGeneration, props.workId)
  failure.value = held ? null : { id: target.id, message: t('passages.notShown') }
}

/** A changed title of another row gives way only after the user agrees to discard it. */
async function discardOpenTitle(): Promise<boolean> {
  const open = editing.value
  if (!open || !base || draft.value === base.title) return true
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return false
  const ok = await confirm({ message: t('passages.discardBody') })
  return ok && mounted && editing.value === open && !busy.value
}

async function startEdit(row: PassageRow): Promise<void> {
  const workId = props.workId
  if (busy.value || !(await discardOpenTitle())) return
  if (!owned(workId) || busy.value) return
  editing.value = row.id
  draft.value = row.title
  base = { title: row.title, revision: row.revision }
  failure.value = null
  await nextTick()
  titleField.value[0]?.focus()
}

function cancelEdit(): void {
  if (busy.value) return
  editing.value = null
  failure.value = null
}

const tooLong = computed(() => editing.value !== null && titleTooLong(draft.value))

async function save(row: PassageRow): Promise<void> {
  const workId = props.workId
  if (busy.value || !base || !owned(workId) || titleTooLong(draft.value)) return
  const submitted = { workId, passageId: row.id, value: draft.value, base }
  await settleSave(submitted, saveTitleOfPane(props.ownerTabId, props.ownerGeneration, submitted))
}

/** Ends a Save of this pane, also one that a panel unmounted since then started. */
async function settleSave(submitted: TitleDraft, done: Promise<void>): Promise<void> {
  pending.value = { id: submitted.passageId, action: 'save' }
  failure.value = null
  try {
    await done
    // The panel may be gone: the pane still holds the draft.
    settleTitleDraft(props.ownerTabId, props.ownerGeneration, submitted)
    if (editing.value === submitted.passageId && draft.value === submitted.value) editing.value = null
  } catch (error) {
    if (mounted) failure.value = { id: submitted.passageId, message: refusalMessage(error, 'passages.notSaved') }
  } finally {
    if (running(submitted.passageId, 'save')) pending.value = null
  }
}

const corrections = computed(() => {
  const byId = new Map(rows.value.map((row) => [row.id, row]))
  return new Map(rows.value.map((row) => {
    const targets = (row.corrected_by ?? []).flatMap((id) => byId.get(id) ?? [])
    return [row.id, targets] as const
  }))
})

const moveTargets = computed(() => moving.value ? corrections.value.get(moving.value.id) ?? [] : [])

function followLinkFocus(event: Event) {
  const row = event.currentTarget instanceof HTMLElement
    ? event.currentTarget.closest('[data-prks-role="work-passage"]')
    : null
  const held = row?.contains(document.activeElement)
  return async () => {
    if (!held) return
    await nextTick()
    if (row?.isConnected && document.activeElement === document.body) {
      row.querySelector<HTMLElement>('[data-prks-role="work-passage-move-links"], [data-prks-role="work-passage-move"] :is(button, input, select):enabled')?.focus()
    }
  }
}

function cancelMove(event: MouseEvent): void {
  const restore = followLinkFocus(event)
  moving.value = null
  void restore()
}

async function chooseLinks(row: PassageRow, event: MouseEvent): Promise<void> {
  const workId = props.workId
  if (busy.value) return
  const restore = followLinkFocus(event)
  pending.value = { id: row.id, action: 'read' }
  failure.value = null
  moved.value = null
  moving.value = null
  let links: ProjectReference[] | null
  try {
    links = await passageLinks(row.id, row.pending === true)
  } catch {
    links = null
  } finally {
    pending.value = null
  }
  if (!owned(workId)) return
  const to = corrections.value.get(row.id)?.[0]
  if (links === null) moved.value = { id: row.id, message: t('passages.moveLinks.unread') }
  else if (!links.length || !to) moved.value = { id: row.id, message: t('passages.moveLinks.none') }
  else moving.value = { id: row.id, links, chosen: [], to: to.id }
  await restore()
}

async function moveLinks(row: PassageRow, event: SubmitEvent): Promise<void> {
  const workId = props.workId
  const choice = moving.value
  const to = rows.value.find((other) => other.id === choice?.to)
  if (busy.value || !choice || !to || !choice.chosen.length || !owned(workId)) return
  const restore = followLinkFocus(event)
  pending.value = { id: row.id, action: 'move' }
  try {
    const links = choice.links.filter((link) => choice.chosen.includes(link.link_id))
    await moveLinksToCorrection(links, to.id, {
      label: passageLabel(to), kind: null, passage: passagePlace(to, props.workTitle ?? ''),
    })
    moving.value = null
    moved.value = { id: row.id, message: t('passages.moveLinks.done', { count: links.length }) }
  } catch (err) {
    const reason = projectActionMessage(err, '')
    failure.value = {
      id: row.id,
      message: reason ? t('passages.moveLinks.refused', { reason }) : t('passages.moveLinks.failed'),
    }
  } finally {
    pending.value = null
    await restore()
  }
}

function toggleLinks(): void {
  const choice = moving.value
  if (!choice || busy.value) return
  choice.chosen = choice.chosen.length === choice.links.length ? [] : choice.links.map(link => link.link_id)
}

function linkDetail(link: ProjectReference): string {
  return [link.question_statement, linkRoleLabel(link.role)].filter(Boolean).join(' · ')
}

/** The delete confirmation names how many Research Projects lose a link (without a server answer, that links go too), and how many Arguments lose the quote. */
async function deleteMessage(row: PassageRow): Promise<string> {
  const quote = excerpt(row.quote, 120)
  let projects: number | null
  try {
    projects = await countLinkingProjects('passage', row.id)
  } catch {
    projects = null
  }
  const message = projects === null
    ? t('passages.deleteDialog.messageLinksUnknown', { quote })
    : projects
      ? t('passages.deleteDialog.messageLinked', { quote, count: projects })
      : t('passages.deleteDialog.message', { quote })
  const count = await countQuotingArguments(row.id)
  return count ? `${message} ${t('passages.deleteDialog.quotedBy', { count })}` : message
}

async function countQuotingArguments(passageId: string): Promise<number> {
  const list = (await window.fetchArguments?.()) ?? []
  return list.filter(({ sources }) => sources?.some(({ passage_id: quoted }) => quoted === passageId)).length
}

async function copyStranded(held: TitleDraft): Promise<void> {
  await copyText(held.passageId, held.value)
}

async function discardStranded(held: TitleDraft): Promise<void> {
  if (!window.prksConfirmDestructive) return
  const confirmed = await window.prksConfirmDestructive({
    title: t('passages.stranded.discardConfirm.title'),
    message: t('passages.stranded.discardConfirm.message'),
    confirmLabel: t('passages.stranded.discard'),
  })
  if (confirmed && mounted) stranded.value = stranded.value.filter((item) => item !== held)
}

async function remove(row: PassageRow, event: MouseEvent): Promise<void> {
  if (busy.value || !window.prksConfirmDestructive) return
  const workId = props.workId
  const opener = event.currentTarget
  const hadFocus = opener === document.activeElement
  const stillShown = () => owned(workId) && rows.value.some((item) => item.id === row.id)
  pending.value = { id: row.id, action: 'check' }
  failure.value = null
  try {
    const message = await deleteMessage(row)
    if (!stillShown()) return
    const confirmed = await window.prksConfirmDestructive({
      title: t('passages.deleteDialog.title'),
      message,
      confirmLabel: t('passages.deleteDialog.confirm'),
    })
    if (!confirmed || !stillShown()) return
    pending.value = { id: row.id, action: 'delete' }
    await deletePassage(row, workId)
  } catch (error) {
    if (stillShown()) failure.value = { id: row.id, message: refusalMessage(error, 'passages.notDeleted') }
  } finally {
    pending.value = null
    await nextTick()
    if (hadFocus && document.activeElement === document.body && opener instanceof HTMLButtonElement && stillShown()) {
      opener.focus()
    }
  }
}
</script>

<template>
  <div v-if="visible" class="doc-meta-card" data-prks-work-passages v-on="findFocus.section">
    <div class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('passages.title') }}</h3>
      <PrksButton
        v-if="fileAssetId && !book"
        variant="ghost"
        size="sm"
        data-prks-role="work-passage-region"
        :disabled="picking"
        @click="pickRegion"
      >
        {{ t('passages.region.action') }}
      </PrksButton>
    </div>
    <div v-if="selecting" class="prks-work-passages__actions">
      <PrksInlineMessage status>{{ t('passages.region.picking') }}</PrksInlineMessage>
      <PrksButton
        variant="ghost"
        size="sm"
        data-prks-role="work-passage-region-cancel"
        @click="cancelRegion(props.ownerTabId, props.ownerGeneration, props.workId, props.fileAssetId)"
      >
        {{ t('common.action.cancel') }}
      </PrksButton>
    </div>
    <PrksInlineMessage v-if="regionFailure" tone="error" status>{{ regionFailure }}</PrksInlineMessage>
    <PrksInlineMessage v-if="unread" tone="warning">{{ t('passages.unread') }}</PrksInlineMessage>
    <ul v-if="refused.length" class="prks-work-passages" :aria-label="t('passages.refused.title')">
      <li v-for="capture in refused" :key="capture.opId" class="prks-work-passages__row" data-prks-role="work-passage-refused">
        <PrksInlineMessage tone="warning">{{ reason(capture) }}</PrksInlineMessage>
        <blockquote class="prks-work-passages__quote">{{ excerpt(capture.quote, 280) }}</blockquote>
        <p class="meta-row prks-work-passages__meta">{{ pageReference(capture.place) }}</p>
        <div class="prks-work-passages__actions">
          <PrksButton variant="ghost" size="sm" data-prks-role="work-passage-refused-copy" @click="copyRefused(capture)">
            {{ t('passages.refused.copy') }}
          </PrksButton>
          <PrksButton
            variant="quiet-danger"
            size="sm"
            data-prks-role="work-passage-refused-discard"
            :disabled="busy !== null"
            :busy="running(capture.opId, 'discard')"
            :busy-label="t('passages.discarding')"
            @click="discard(capture)"
          >
            {{ t('passages.refused.discard') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-if="copiedRefused && copiedRefused.id === capture.opId" :tone="copiedRefused.ok ? 'neutral' : 'error'">
          {{ refusedCopyMessage }}
        </PrksInlineMessage>
        <PrksInlineMessage v-if="failure && failure.id === capture.opId" tone="error" status>{{ failure.message }}</PrksInlineMessage>
      </li>
    </ul>
    <PrksInlineMessage v-if="queueUnread" tone="warning">{{ t('passages.queueUnread') }}</PrksInlineMessage>
    <div
      v-for="held in stranded"
      :key="`${held.passageId}:${held.base.revision}:${held.value}`"
      class="prks-work-passages__row"
      data-prks-role="stranded-title"
    >
      <PrksInlineMessage tone="warning">{{ t('passages.stranded.gone') }}</PrksInlineMessage>
      <p class="meta-row">{{ t('passages.titleLabel') }}</p>
      <p class="prks-work-passages__title">{{ held.value }}</p>
      <div class="prks-work-passages__actions">
        <PrksButton variant="secondary" size="sm" data-prks-role="stranded-title-copy" @click="copyStranded(held)">
          {{ t('passages.stranded.copy') }}
        </PrksButton>
        <PrksButton variant="quiet-danger" size="sm" data-prks-role="stranded-title-discard" @click="discardStranded(held)">
          {{ t('passages.stranded.discard') }}
        </PrksButton>
        <span v-if="copied?.id === held.passageId" class="meta-row">{{ titleCopyMessage }}</span>
      </div>
    </div>
    <p v-if="rows.length === 0 && refused.length === 0 && !unread" class="meta-row">{{ t(readOnly ? 'libraryRole.noPassages' : book ? 'passages.bookHint' : 'passages.hint') }}</p>
    <div v-if="rows.length >= 3 || filter || findFocus.held.value" class="prks-work-passages__find">
      <PrksNameFilter
        v-model="filter"
        v-on="findFocus.filter"
        :input-id="headingId + '-filter'"
        :label="t('passages.find')"
        :placeholder="t('passages.filterPlaceholder')"
        :maxlength="240"
        @submit="openOnlyMatch"
      />
      <div aria-live="polite">
        <PrksScopeLine v-if="query" :shown="matches.size" :total="rows.length" :filter="query" />
      </div>
    </div>
    <ul v-if="shownRows.length" class="prks-work-passages" :aria-labelledby="headingId">
      <li v-for="row in shownRows" :key="row.id" class="prks-work-passages__row" data-prks-role="work-passage">
        <p v-if="row.title && editing !== row.id" class="prks-work-passages__title">{{ row.title }}</p>
        <PassageQuote :pattern="pattern" :quote="row.quote" :name="passageName(row)" />
        <p class="meta-row prks-work-passages__meta">
          <button
            v-if="editing !== row.id && row.asset_id === fileAssetId && row.source_state === 'current'"
            type="button"
            class="prks-work-passages__page"
            :aria-label="t('passages.goToNamed', { name: passageName(row) }) + ' · ' + pageReference(row)"
            :title="t(book ? 'passages.goToText' : 'passages.goTo')"
            @click="goTo(row)"
          >{{ pageReference(row) }}</button><template v-else>{{ pageReference(row) }}</template>{{ meta(row) }}
        </p>
        <form v-if="editing === row.id" class="prks-work-passages__edit" @submit.prevent="save(row)">
          <label class="meta-row" :for="`${headingId}-title-${row.id}`">{{ t('passages.titleLabel') }}</label>
          <input
            :id="`${headingId}-title-${row.id}`"
            ref="titleField"
            v-model="draft"
            class="prks-input"
            type="text"
            :aria-invalid="tooLong ? 'true' : undefined"
            :readonly="running(row.id, 'save')"
            autocomplete="off"
            @keydown.esc.stop.prevent="cancelEdit"
          />
          <PrksInlineMessage v-if="tooLong" tone="warning" data-prks-role="title-too-long">{{ t('passages.titleTooLong') }}</PrksInlineMessage>
          <div class="prks-work-passages__actions">
            <PrksButton variant="primary" size="sm" type="submit" :disabled="tooLong || busy !== null" :busy="running(row.id, 'save')" :busy-label="t('passages.saving')">
              {{ t('passages.save') }}
            </PrksButton>
            <PrksButton variant="ghost" size="sm" :disabled="busy !== null" @click="cancelEdit">
              {{ t('passages.cancel') }}
            </PrksButton>
          </div>
        </form>
        <div v-else-if="moving?.id !== row.id" class="prks-work-passages__actions prks-work-passages__tools">
          <PrksButton
            v-if="row.asset_id === fileAssetId && correcting !== row.id"
            variant="ghost"
            size="sm"
            :aria-label="t('passages.correctNamed', { name: passageName(row) })"
            :disabled="busy !== null"
            icon="scan-text"
            data-prks-edit
            @click="correct(row, row)"
          >
            {{ t('passages.correct') }}
          </PrksButton>
          <PrksButton
            v-if="corrections.get(row.id)?.length"
            variant="ghost"
            size="sm"
            :icon="running(row.id, 'read') ? 'clock' : 'link'"
            data-prks-role="work-passage-move-links"
            :disabled="busy !== null"
            :busy="running(row.id, 'read')"
            :compact-label="t('passages.moveLinks.action')"
            :aria-label="t('passages.moveLinks.actionNamed', { name: passageName(row) })"
            @click="chooseLinks(row, $event)"
          />
          <PrksButton
            variant="ghost"
            size="sm"
            :disabled="busy !== null"
            :aria-label="t('passages.renameNamed', { name: passageName(row) })"
            icon="pencil"
            :compact-label="t('passages.rename')"
            data-prks-edit
            @click="startEdit(row)"
          />
          <PrksButton
            variant="quiet-danger"
            size="sm"
            :disabled="busy !== null"
            :aria-label="t('passages.deleteNamed', { name: passageName(row) })"
            :busy="running(row.id, 'check') || running(row.id, 'delete')"
            :icon="running(row.id, 'check') || running(row.id, 'delete') ? 'clock' : 'trash'"
            :compact-label="t('passages.delete')"
            data-prks-edit
            @click="remove(row, $event)"
          />
        </div>
        <p v-if="progressOf(row.id)" class="meta-row prks-work-passages__progress" aria-hidden="true">{{ progressOf(row.id) }}</p>
        <form
          v-if="moving && moving.id === row.id"
          class="prks-work-passages__edit"
          data-prks-role="work-passage-move"
          @submit.prevent="moveLinks(row, $event)"
        >
          <p class="meta-row">
            {{ t('passages.moveLinks.intro', { name: passageLabel(moveTargets.find((to) => to.id === moving?.to) ?? row) }) }}
          </p>
          <PrksChoiceGroup
            v-if="moveTargets.length > 1 && moveTargets.length <= 4"
            :id="`${headingId}-move-to-${row.id}`"
            v-model="moving.to"
            :label="t('passages.moveLinks.to')"
            :choices="moveTargets.map((to) => to.id)"
            :label-for="(id) => passageLabel(moveTargets.find((to) => to.id === id) ?? row)"
            :disabled="busy !== null"
            data-prks-role="work-passage-move-to"
          />
          <template v-else-if="moveTargets.length > 4">
            <label class="meta-row" :for="`${headingId}-move-to-${row.id}`">{{ t('passages.moveLinks.to') }}</label>
            <select :id="`${headingId}-move-to-${row.id}`" :disabled="busy !== null" v-model="moving.to" class="prks-input" data-prks-role="work-passage-move-to">
              <option v-for="to in moveTargets" :key="to.id" :value="to.id">{{ passageLabel(to) }}</option>
            </select>
          </template>
          <div v-if="moving.links.length > 1" class="prks-work-passages__selection">
            <span class="meta-row" role="status">{{ t('bulk.selected', { count: moving.chosen.length }) }}</span>
            <PrksButton
              variant="ghost"
              size="sm"
              data-prks-role="toggle-links"
              :disabled="busy !== null"
              @click="toggleLinks"
            >
              {{ moving.chosen.length === moving.links.length ? t('passages.moveLinks.clearAll') : t('passages.moveLinks.selectAll') }}
            </PrksButton>
          </div>
          <label v-for="link in moving.links" :key="link.link_id" class="prks-work-passages__choice" data-prks-role="work-passage-move-choice">
            <input v-model="moving.chosen" type="checkbox" :value="link.link_id" :disabled="busy !== null" />
            <span><strong>{{ link.project_title }}</strong> · {{ linkDetail(link) }}</span>
          </label>
          <div class="prks-work-passages__actions">
            <PrksButton
              variant="primary"
              size="sm"
              type="submit"
              data-prks-role="work-passage-move-confirm"
              :disabled="!moving.chosen.length || busy !== null"
              :busy="running(row.id, 'move')"
              :busy-label="t('passages.moveLinks.moving')"
            >
              {{ t('passages.moveLinks.confirm') }}
            </PrksButton>
            <PrksButton
              variant="ghost"
              size="sm"
              data-prks-role="work-passage-move-cancel"
              :disabled="busy !== null"
              @click="cancelMove"
            >
              {{ t('passages.cancel') }}
            </PrksButton>
          </div>
        </form>
        <PrksInlineMessage v-if="moved && moved.id === row.id" status>{{ moved.message }}</PrksInlineMessage>
        <div v-if="correcting === row.id" class="prks-work-passages__correction">
          <PrksInlineMessage status>{{ t(book ? 'passages.correctingBook' : 'passages.correcting') }}</PrksInlineMessage>
          <PrksButton variant="ghost" size="sm" data-prks-role="work-passage-correction-cancel" :disabled="busy !== null" @click="correct(null, row)">
            {{ t('passages.cancel') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-if="failure && failure.id === row.id" tone="error" status>{{ failure.message }}</PrksInlineMessage>
      </li>
    </ul>
    <p class="prks-sr-only" role="status">{{ (pending ? progressOf(pending.id) : '') || refusedCopyMessage || titleCopyMessage }}</p>
  </div>
</template>

<style scoped>
.prks-work-passages__find {
  margin: var(--space-xs) 0 var(--space-sm);
}

.prks-work-passages__find :deep(.prks-scope-line) {
  margin-top: var(--space-sm);
}

.prks-work-passages__find :deep(.prks-name-filter) {
  width: 100%;
  min-width: 0;
}

@media (max-width: 900px), (any-pointer: coarse) {
  .prks-work-passages__find :deep(input) {
    min-height: 44px;
    font-size: max(16px, var(--text-md));
  }

  .prks-work-passages__find :deep(button) {
    min-width: 44px;
    min-height: 44px;
  }
}

.prks-work-passages {
  list-style: none;
  margin: 0;
  padding: 0;
}

.prks-work-passages__row {
  padding: var(--space-sm) 0;
  border-top: 1px solid var(--border);
}

.prks-work-passages__title {
  margin: 0 0 var(--space-xs);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.prks-work-passages__quote {
  margin: 0;
  padding-left: var(--space-sm);
  border-left: 2px solid var(--border);
  overflow-wrap: anywhere;
}

.prks-work-passages__meta {
  margin: var(--space-xs) 0 0;
}

.prks-work-passages__page {
  color: var(--text-secondary);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 0.2em;
  background: transparent;
  border: none;
  padding: 0;
  text-align: start;
  min-height: var(--control-height-md);
  cursor: pointer;
}

.prks-work-passages__page:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}

.prks-work-passages__actions .prks-btn {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

@media (max-width: 900px), (any-pointer: coarse) {
  .prks-work-passages__page,
  .prks-work-passages__actions .prks-btn,
  .prks-work-passages__selection .prks-btn,
  .prks-work-passages__choice,
  [data-prks-role="work-passage-region"] { min-height: 44px; }
}

.prks-work-passages__tools > :first-child:not(.prks-btn--compact) {
  padding-inline: var(--space-xs);
  gap: var(--space-xs);
  flex: 1 1 0;
  min-width: 0;
  justify-content: flex-start;
}

.prks-work-passages__progress {
  margin: var(--space-xs) 0 0;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.prks-work-passages__edit {
  display: grid;
  gap: var(--space-xs);
  margin-top: var(--space-xs);
}

.prks-work-passages__selection {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-xs);
}

.prks-work-passages__choice {
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  padding: var(--space-xs) var(--space-sm);
  font-size: var(--text-md);
  overflow-wrap: anywhere;
  cursor: pointer;
}

.prks-work-passages__choice input {
  flex: none;
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--accent);
}

.prks-work-passages__choice:has(:checked) {
  background: var(--surface-selected);
}

.prks-work-passages__correction {
  display: grid;
  gap: var(--space-xs);
  justify-items: start;
  margin-top: var(--space-xs);
}

.prks-work-passages__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
  margin-top: var(--space-xs);
}
</style>
