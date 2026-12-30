<script setup lang="ts">
/** The text that a user typed from the page, beside its picture. A text that is not saved stays while the pane shows other pages. */
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PagesChanged, readTranscriptions, saveTranscription, TranscriptionChanged, type PicturePage } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import { useConnected } from '../../components/use-connected'
import { newDomId } from '../../components/dom-id'
import { t, type LiveText } from '../../i18n'
import { useDetailEditLeave } from '../detail-edit-leave'
import { nameMatches } from '../name-filter'
import { matchParts } from '../search/result-matches'
import { putPages } from './pages'

const props = defineProps<{
  workId: string
  pages: readonly PicturePage[]
  page: PicturePage
  number: number
  editable: boolean
  /** The panel is on the screen. */
  shown: boolean
  /** What the search found: the first of these that a page holds is shown. */
  found?: readonly string[] | null
}>()
const emit = defineEmits<{ open: [assetId: string] }>()

interface Text { readonly text: string; readonly revision: number }
interface Draft { text: string; was: string; revision: number }

const root = ref<HTMLElement | null>(null)
const headingId = newDomId()
const fieldId = newDomId()
const problemId = newDomId()
const connected = useConnected()

const id = computed(() => props.page.asset_id)
const texts = reactive(new Map<string, Text>())
const drafts = reactive(new Map<string, Draft>())
const draft = computed(() => drafts.get(id.value))
const missing = (page: PicturePage) => page.transcription_revision > (texts.get(page.asset_id)?.revision ?? 0)
const text = computed(() => texts.get(id.value)?.text ?? '')

/** Texts that were not saved, of pages that are gone now. */
const orphans = ref<{ id: string; text: string }[]>([])
const leave = useDetailEditLeave(null, () => orphans.value.length > 0 || [...drafts.values()].some((one) => one.text.trim() !== one.was), () => t('pictures.text.discard'))
watch([drafts, orphans], leave.sync)
watch(() => props.pages.map((page) => page.asset_id), (ids) => {
  for (const [assetId, one] of drafts) {
    if (ids.includes(assetId)) continue
    drafts.delete(assetId)
    if (one.text.trim() !== one.was) orphans.value.push({ id: assetId, text: one.text })
  }
})
function forget(id: string): void {
  orphans.value = orphans.value.filter((one) => one.id !== id)
}

// Reading

const notRead = shallowRef<LiveText | null>(null)
const query = ref('')
let wanted = props.found ?? null
const end = new AbortController()
let reading: Promise<void> | null = null
const revisions = () => props.pages.map((page) => page.transcription_revision).join()

function read(): Promise<void> {
  reading ??= readMissing().finally(() => { reading = null })
  return reading
}
async function readMissing(): Promise<void> {
  notRead.value = null
  try {
    for (let before = ''; props.pages.some(missing) && before !== revisions();) {
      before = revisions()
      for (const { asset_id: assetId, text: own, revision } of await readTranscriptions(props.workId, end.signal)) {
        if (revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: own, revision })
      }
    }
    showFound()
  } catch (error) {
    if (!end.signal.aborted) notRead.value = requestFailureText(error, () => t('pictures.text.notRead'))
  }
}
watch([() => props.shown, revisions], ([shown]) => {
  if (shown) void read()
}, { immediate: true })
watch(connected, (now) => { if (now && notRead.value) void read() })
onBeforeUnmount(() => end.abort())

function showFound(): void {
  const words = wanted ?? []
  wanted = null
  for (const word of words) {
    const page = props.pages.find((one) => nameMatches(texts.get(one.asset_id)?.text ?? '', word))
    if (!page) continue
    query.value = word
    emit('open', page.asset_id)
    void nextTick(() => root.value?.querySelector('mark')?.scrollIntoView?.({ block: 'center' }))
    return
  }
}
const parts = computed(() => (query.value ? matchParts(text.value, query.value) : [{ text: text.value, hit: false }]))

// Writing

const busy = ref(false)
const problem = shallowRef<LiveText | null>(null)
/** The page where another text came first. It can be replaced again before the user chooses. */
const clashAt = ref('')
const clash = computed(() => (clashAt.value === id.value ? texts.get(id.value) ?? null : null))
watch(id, () => { problem.value = null })

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}

async function write(): Promise<void> {
  query.value = ''
  // Typing over a text that this page did not show would replace it.
  if (!draft.value && missing(props.page)) await read()
  if (!draft.value && !missing(props.page)) drafts.set(id.value, { text: text.value, was: text.value, revision: texts.get(id.value)?.revision ?? 0 })
  void focus('textarea')
}

async function save(): Promise<void> {
  const [assetId, one] = [id.value, draft.value]
  if (!one || busy.value) return
  busy.value = true
  problem.value = null
  const typed = one.text.replace(/\r\n?/g, '\n').trim()
  try {
    const pages = await saveTranscription(assetId, typed, one.revision)
    const revision = pages.find((page) => page.asset_id === assetId)?.transcription_revision ?? 0
    // Another revision, or a newer text here: somebody has replaced it already.
    if (revision <= one.revision + 1 && revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: typed, revision })
    clashAt.value = ''
    // What was typed during the request stays in the field.
    if (one.text.replace(/\r\n?/g, '\n').trim() === typed) drafts.delete(assetId)
    else Object.assign(one, { was: typed, revision })
    putPages(props.workId, pages)
    window.prksOfflineMarkEntityChanged?.('work', props.workId, { refill: true })
    if (assetId === id.value && !drafts.has(assetId)) void focus('[data-transcribe]')
  } catch (error) {
    if (error instanceof TranscriptionChanged) {
      if (error.revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: error.text, revision: error.revision })
      clashAt.value = assetId
    }
    if (error instanceof PagesChanged) putPages(props.workId, error.now)
    else if (assetId === id.value) problem.value = requestFailureText(error, () => t('pictures.text.notSaved'))
  } finally {
    busy.value = false
  }
}
function keepMine(): void {
  Object.assign(draft.value!, { was: clash.value!.text, revision: clash.value!.revision })
  clashAt.value = ''
  void save()
}
function takeTheirs(): void {
  clashAt.value = ''
  drop()
}
async function cancel(): Promise<void> {
  const one = draft.value
  if (one && one.text.trim() !== one.was && !(await window.prksConfirmUnsavedRouteLeave?.({ message: t('pictures.text.discard') }))) return
  drop()
}
function drop(): void {
  drafts.delete(id.value)
  problem.value = null
  void focus('[data-transcribe]')
}

defineExpose({ write })
</script>

<template>
  <section ref="root" class="page-text" :aria-labelledby="headingId">
    <h2 :id="headingId" class="page-text__heading">{{ t('pictures.text.title', { page: number }) }}</h2>
    <div v-for="one in orphans" :key="one.id" class="page-text__clash" role="alert" data-transcription-orphan>
      <p class="prks-status prks-status--danger">{{ t('pictures.text.pageGone') }}</p>
      <blockquote class="page-text__other" dir="auto">{{ one.text }}</blockquote>
      <PrksButton size="sm" variant="ghost" @click="forget(one.id)">{{ t('pictures.region.forget') }}</PrksButton>
    </div>
    <form v-if="editable && draft" class="page-text__form" @submit.prevent="save">
      <label :for="fieldId" class="prks-sr-only">{{ t('pictures.text.title', { page: number }) }}</label>
      <textarea :id="fieldId" v-model="draft.text" class="prks-textarea page-text__field" rows="12" maxlength="100000" dir="auto" :aria-describedby="problem || clash ? problemId : undefined"></textarea>
      <div v-if="clash" :id="problemId" class="page-text__clash" role="alert" data-transcription-clash>
        <p class="prks-status prks-status--danger">{{ t('pictures.text.changed') }}</p>
        <blockquote class="page-text__other" dir="auto">{{ clash.text || t('pictures.text.empty') }}</blockquote>
        <PrksButton size="sm" :busy="busy" @click="keepMine">{{ t('pictures.text.keepMine') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" :disabled="busy" @click="takeTheirs">{{ t('pictures.text.takeTheirs') }}</PrksButton>
      </div>
      <p v-else-if="problem" :id="problemId" class="prks-status prks-status--danger" role="alert">{{ problem() }}</p>
      <div v-if="!clash" class="page-text__actions">
        <PrksButton size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
      </div>
    </form>
    <template v-else>
      <p v-if="notRead && missing(page)" class="prks-status prks-status--danger page-text__actions" role="alert">
        {{ notRead() }}
        <PrksButton size="sm" @click="read">{{ t('common.action.retry') }}</PrksButton>
      </p>
      <p v-else-if="missing(page)" class="meta-row" role="status">{{ t('common.status.loading') }}</p>
      <p v-else-if="!text" class="meta-row">{{ t('pictures.text.none') }}</p>
      <p v-if="text" class="page-text__text" dir="auto" data-transcription><template v-for="(part, at) in parts" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></p>
      <div v-if="editable" class="page-text__actions" data-prks-edit>
        <PrksButton size="sm" icon="pencil" data-transcribe @click="write">{{ text ? t('pictures.text.edit') : t('pictures.text.write') }}</PrksButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.page-text { display: grid; gap: var(--space-sm); }
.page-text p { margin: 0; }
.page-text__heading { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.page-text__form { display: grid; gap: var(--space-sm); }
.page-text__field { width: 100%; box-sizing: border-box; font-size: var(--text-md); line-height: 1.6; resize: vertical; }
.page-text__text { font-size: var(--text-md); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; }
.page-text__actions, .page-text__clash { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.page-text__clash p { flex: 1 1 100%; }
.page-text__other { flex: 1 1 100%; max-height: 10rem; margin: 0; padding: var(--space-xs) var(--space-sm); overflow-y: auto; border-inline-start: 2px solid var(--border-strong); color: var(--text-secondary); overflow-wrap: anywhere; white-space: pre-wrap; }
mark { background: var(--note-mark); color: var(--text-primary); }
</style>
