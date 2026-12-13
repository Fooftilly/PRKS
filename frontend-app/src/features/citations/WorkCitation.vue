<script setup lang="ts">
/**
 * The Work panel's formatted citation (Citation V1, #41).
 *
 * Shown inside the Metadata disclosure. It reads the Work's CSL-JSON item
 * from the server only while that disclosure is open, formats it in the
 * Work's style (or the Library's default) and copies it as rich text. An
 * imported style that is gone is cited in the Library's default.
 * It is a read of the saved record: an edit that has not reached PRKS yet
 * shows once it has.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { t } from '../../i18n'
import { fetchCslItems } from '../../api/citations'
import { PrksApiError, isAbortError } from '../../api/http'
import { formatCitations, type CitationEntry } from './engine'
import { copyRichText } from './export'
import { citationStyleLabel, effectiveCitationStyle, isImportedStyleId, libraryCitationStyle, loadImportedStyles } from './styles'

const props = defineProps<{
  workId: string
  /** The Work's own style id, or '' for the Library's default. */
  workStyle: string
  /** Changes when the Work's bibliographic fields change, so the preview re-reads. */
  revision: string
}>()

type State = 'idle' | 'loading' | 'ready' | 'error'

const root = ref<HTMLElement | null>(null)
const state = ref<State>('idle')
const entry = ref<CitationEntry | null>(null)
const copyState = ref<'idle' | 'copied' | 'failed'>('idle')
const copyLabel = computed(() =>
  copyState.value === 'copied' ? t('common.status.copied') : copyState.value === 'failed' ? t('common.status.copyFailed') : t('citations.copy'),
)
const style = computed(() => effectiveCitationStyle(props.workStyle))
const styleLabel = computed(() => citationStyleLabel(style.value))

let disclosure: HTMLDetailsElement | null = null
let controller: AbortController | null = null
let copyTimer = 0
let copyAttempt = 0
let loaded = ''

function key(): string {
  return `${props.workId}\n${style.value}\n${props.revision}`
}

/** An imported style is used only once the Library's list says it exists. */
async function importedStylesRead(): Promise<void> {
  if (!isImportedStyleId(props.workStyle) && !isImportedStyleId(libraryCitationStyle())) return
  try {
    await loadImportedStyles()
  } catch {
    /* Cited in a style PRKS ships until the list can be read. */
  }
}

/**
 * Format in the effective style. An imported style another session deleted
 * answers 404 while this page's list still has it: read the list again, so
 * the style falls back to the Library's, and format once more.
 */
async function formatWithLiveStyle(items: Parameters<typeof formatCitations>[0]): ReturnType<typeof formatCitations> {
  const tried = style.value
  try {
    return await formatCitations(items, tried)
  } catch (error) {
    if (!(isImportedStyleId(tried) && error instanceof PrksApiError && error.status === 404)) throw error
    await loadImportedStyles(true)
    if (style.value === tried) throw error
    return formatCitations(items, style.value)
  }
}

async function load(): Promise<void> {
  if (disclosure && !disclosure.open) return
  await importedStylesRead()
  if (disclosure && !disclosure.open) return
  const wanted = key()
  if (loaded === wanted && state.value === 'ready') return
  controller?.abort()
  const current = new AbortController()
  controller = current
  state.value = 'loading'
  try {
    const { items } = await fetchCslItems([props.workId], current.signal)
    const formatted = items.length ? await formatWithLiveStyle(items) : null
    if (current.signal.aborted) return
    entry.value = formatted?.entries[0] ?? null
    state.value = entry.value ? 'ready' : 'error'
    loaded = key()
  } catch (error) {
    if (isAbortError(error) || current.signal.aborted) return
    state.value = 'error'
  }
}

function onToggle(): void {
  if (disclosure?.open) void load()
}

function resetFeedback(): void {
  ++copyAttempt
  window.clearTimeout(copyTimer)
  copyState.value = 'idle'
}

async function copy(): Promise<void> {
  const shown = entry.value
  if (!shown || state.value !== 'ready' || loaded !== key()) return
  const attempt = ++copyAttempt
  window.clearTimeout(copyTimer)
  try {
    await copyRichText(shown.html, shown.text)
    if (attempt !== copyAttempt) return
    copyState.value = 'copied'
  } catch {
    if (attempt !== copyAttempt) return
    copyState.value = 'failed'
  }
  copyTimer = window.setTimeout(() => {
    copyState.value = 'idle'
  }, 1500)
}

onMounted(() => {
  disclosure = root.value?.closest('details') ?? null
  disclosure?.addEventListener('toggle', onToggle)
  void load()
})

watch(key, () => {
  resetFeedback()
  controller?.abort()
  state.value = 'idle'
  entry.value = null
  void load()
})

onBeforeUnmount(() => {
  disclosure?.removeEventListener('toggle', onToggle)
  controller?.abort()
  resetFeedback()
})
</script>

<template>
  <div ref="root" class="work-citation" data-prks-role="work-citation">
    <div class="work-citation__header">
      <p class="meta-row work-citation__heading">
        <strong>{{ t('citations.heading') }}</strong>
        <span class="work-citation__style" data-prks-role="work-citation-style">{{ styleLabel }}</span>
      </p>
      <!-- Keep the same focusable element during retry. The copy handler
           rejects activation until the displayed entry is ready. -->
      <PrksButton
        size="sm"
        :icon="state === 'error' ? 'refresh-cw' : copyState === 'copied' ? 'check' : 'copy'"
        :compact-label="state !== 'error' && copyState === 'idle' ? copyLabel : undefined"
        class="work-citation__copy"
        :data-prks-role="state === 'error' ? 'work-citation-retry' : 'work-citation-copy'"
        :aria-disabled="state === 'loading' || state === 'idle' ? 'true' : undefined"
        aria-live="polite"
        @click="state === 'error' ? load() : copy()"
      >{{ state === 'error' ? t('common.action.retry') : copyLabel }}</PrksButton>
    </div>
    <p class="work-citation__text" data-prks-role="work-citation-text" aria-live="polite">
      <template v-if="state === 'ready' && entry">
        <template v-for="(run, index) in entry.runs" :key="index">
          <i v-if="run.italic">{{ run.text }}</i>
          <template v-else>{{ run.text }}</template>
        </template>
      </template>
      <span v-else-if="state === 'error'" class="meta-row--muted-italic">{{ t('citations.failed') }}</span>
      <span v-else class="meta-row--muted-italic">{{ t('citations.formatting') }}</span>
    </p>
  </div>
</template>
