<script setup lang="ts">
/**
 * "Save a copy in PRKS" for a Work without a PDF whose address is an item of an
 * outside source: the Work keeps its notes, id and address, and gets the PDF.
 */
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { PrksApiError } from '../../../api/http'
import { newRequestId } from '../../../api/request-id'
import { readSourceItem, rightsText, savedFrom, viewText, whyNotSaved, type SourceItem, type SourcePdf } from '../../../api/sources'
import { dropCopy, saveOwnCopy, saveSourceCopy, type CopyAttempt } from '../../../api/work-pdf'
import PrksButton from '../../../components/PrksButton.vue'
import PrksField from '../../../components/PrksField.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import { itemOf, readSource, sourceHost } from '../../../domain/sources'
import { t } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import LargeUploadRow from '../../add-source/LargeUploadRow.vue'
import { largeUploadsOf } from '../../add-source/large-uploads'
import { formatByteSize } from '../../create-forms/new-file/byte-size'
import { pickedFile, usePdfFile } from './use-pdf-file'

const props = defineProps<{
  workId: string
  address: string
  /** A PDF can be dropped on this part alone; else the parent gives it to `take`. */
  drop?: boolean
}>()

const root = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const named = computed(() => {
  const item = readSource(props.address)
  return item && item.source.saving !== 'none' ? item : null
})
const site = computed(() => named.value?.source.nameInText ?? '')
const { blocked, working, failure, change, reload } = usePdfFile(() => props.workId, root, () => '')

const answer = shallowRef<SourceItem | 'asking' | 'missing' | 'silent' | 'busy' | null>(null)
const item = computed(() => (typeof answer.value === 'object' ? answer.value : null))
const pdf = shallowRef<SourcePdf | null>(null)
let questions = 0

async function ask(): Promise<void> {
  if (!named.value) return
  const question = ++questions
  answer.value = 'asking'
  let found: SourceItem | 'missing' | 'silent' | 'busy'
  try {
    found = await readSourceItem(named.value.source.id, itemOf(named.value))
  } catch (error) {
    const status = error instanceof PrksApiError ? error.status : 0
    found = status === 404 ? 'missing' : status === 503 ? 'busy' : 'silent'
  }
  if (question !== questions) return
  if (typeof found === 'object') pdf.value = found.pdfs[0] ?? null
  answer.value = found
}

function toggle(): void {
  if (!answer.value) return void ask()
  questions += 1
  answer.value = null
  forget()
}

/** The same key for the same PDF: a save that failed is repeated, not made twice. */
const attempts = new Map<object, CopyAttempt>()

function forget(): void {
  for (const attempt of attempts.values()) void dropCopy(attempt)
  attempts.clear()
}

onBeforeUnmount(forget)

async function saved(of: object, make: (attempt: CopyAttempt) => Promise<void>): Promise<void> {
  const attempt = attempts.get(of) ?? { key: newRequestId(), copyShown: false, waiting: '', revision: 0 }
  attempts.set(of, attempt)
  if (await change('save', () => make(attempt))) reload()
  // The page was left while the PDF was on its way.
  if (!attempts.has(of)) await dropCopy(attempt)
}

async function save(): Promise<void> {
  const chosen = pdf.value
  if (chosen) await saved(chosen, (attempt) => saveSourceCopy(props.workId, chosen, attempt))
}

/** The PDF that the user chose last. */
const own = shallowRef<File | null>(null)
const goingUp = computed(() => largeUploadsOf([own.value]))

async function saveFile(file: File | null): Promise<void> {
  const of = item.value
  if (!file || !of || working.value) return
  own.value = file
  await saved(file, (attempt) => saveOwnCopy(props.workId, file, savedFrom(of), attempt))
}

/** A PDF dropped on the page while the item waits for it. Answers whether it is taken. */
function take(file: File | null): boolean {
  if (!file || item.value?.saving !== 'by_hand') return false
  void saveFile(file)
  return true
}

function dropped(event: DragEvent): void {
  if (!props.drop) return
  event.preventDefault()
  take(event.dataTransfer?.files?.[0] ?? null)
}

const facts = computed(() => (item.value ? joinFacts([
  item.value.fields.title ?? '', item.value.version ? t('addSource.item.version', { version: item.value.version }) : '', rightsText(item.value.rights), viewText(item.value),
]) : ''))
const size = (bytes: number) => (bytes ? formatByteSize(bytes) : '')
const problem = computed(() => {
  switch (answer.value) {
    case 'missing': return t('work.saveCopy.missing', { site: site.value })
    case 'silent': return t('work.saveCopy.silent', { site: site.value })
    case 'busy': return t('addSource.item.busy', { site: site.value })
    default: return ''
  }
})

function choosePdf(event: Event): void {
  pdf.value = item.value?.pdfs[Number((event.target as HTMLSelectElement).value)] ?? null
}

defineExpose({ take })
</script>

<template>
  <div v-if="named && !blocked" ref="root" class="work-save-copy" data-prks-save-copy @dragover="drop && $event.preventDefault()" @drop="dropped">
    <PrksButton
      :busy="answer === 'asking'" :busy-label="t('addSource.item.asking', { site })" :disabled="!!working"
      :aria-expanded="!!answer" data-prks-save-copy-open @click="toggle"
    >{{ t('work.saveCopy.open') }}</PrksButton>
    <div v-if="problem" class="work-save-copy__details">
      <PrksInlineMessage tone="warning" status>{{ problem }}</PrksInlineMessage>
      <PrksButton size="sm" @click="ask">{{ t('addSource.item.again') }}</PrksButton>
    </div>
    <div v-else-if="item" class="work-save-copy__details" role="group" :aria-label="t('work.saveCopy.open')">
      <p class="work-save-copy__facts" role="status">{{ facts }}</p>
      <p v-if="whyNotSaved(item)" class="prks-field__help">{{ whyNotSaved(item) }}</p>
      <template v-if="item.saving === 'automatic' && pdf">
        <PrksField v-if="item.pdfs.length > 1" :for-id="`save-copy-pdf-${workId}`" :label="t('addSource.item.whichPdf')">
          <select :id="`save-copy-pdf-${workId}`" class="prks-input" :value="item.pdfs.indexOf(pdf)" :disabled="!!working" @change="choosePdf">
            <option v-for="(one, index) in item.pdfs" :key="one.name" :value="index">{{ joinFacts([one.title || one.name, size(one.size)]) }}</option>
          </select>
        </PrksField>
        <PrksButton
          variant="primary" :busy="!!working" :busy-label="t('work.saveCopy.saving')" data-prks-save-copy-now @click="save"
        >{{ pdf.size ? t('work.saveCopy.saveSize', { size: formatByteSize(pdf.size) }) : t('work.saveCopy.save') }}</PrksButton>
      </template>
      <div v-else-if="item.saving === 'by_hand'" class="work-save-copy__own">
        <a class="prks-btn prks-btn--secondary" :href="item.url" target="_blank" rel="noopener noreferrer">{{ t('addSource.item.openPage', { host: named ? sourceHost(named.source, item.url) : '' }) }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
        <PrksButton
          variant="primary" :busy="!!working" :busy-label="t('work.saveCopy.saving')" data-prks-save-copy-file @click="picker?.click()"
        >{{ t('addSource.item.chooseFile') }}</PrksButton>
        <p class="prks-field__help">{{ t('work.saveCopy.ownHow') }}</p>
        <LargeUploadRow v-for="upload in goingUp" :key="upload.key" class="work-save-copy__upload" :upload="upload" />
        <input ref="picker" class="hidden" type="file" accept="application/pdf,.pdf" :aria-label="t('addSource.item.chooseFile')" @change="saveFile(pickedFile($event))">
      </div>
    </div>
    <PrksInlineMessage v-if="failure()" tone="error" status data-prks-save-copy-error>{{ failure() }}</PrksInlineMessage>
  </div>
</template>

<style scoped>
.work-save-copy {
  display: grid;
  justify-items: center;
  gap: var(--space-sm);
  width: 100%;
  max-width: 34rem;
  margin: 0 auto auto;
  padding-inline: var(--space-md);
}
.work-save-copy__details {
  display: grid;
  justify-items: start;
  gap: var(--space-sm);
  width: 100%;
  padding: var(--space-md);
  border: 1px solid var(--border);
  background: var(--surface);
}
.work-save-copy__facts, .work-save-copy__own > p { margin: 0; overflow-wrap: anywhere; }
.work-save-copy__own > p, .work-save-copy__upload { flex-basis: 100%; }
.work-save-copy__own { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
</style>
