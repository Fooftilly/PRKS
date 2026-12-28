<script setup lang="ts">
/** Stands after a textarea and opens the highlights that can go into it. */
import { inject, onBeforeUnmount, onMounted, ref, toRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import { hideHighlightsFor, highlightsRecordKey, showHighlightsFor, showsHighlightsFor, type HighlightsField } from './session'

const props = defineProps<{
  /** What the field holds now. */
  text: string
  /** The label of the field. */
  name: string
  /** The page shows this text without Markdown. */
  plain?: boolean
  disabled?: boolean
}>()

const record = inject(highlightsRecordKey, null)
const root = ref<HTMLElement | null>(null)
const atEnd = ref(false)
let element: HTMLTextAreaElement | null = null
let form: HTMLFormElement | null = null
let shown: HighlightsField | null = null
let placed = false

function onFocus(): void {
  placed = true
}
/* The list closes before the form: the form listens to the same key later. */
function onKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || !showsHighlightsFor(shown)) return
  event.preventDefault()
  event.stopImmediatePropagation()
  hideHighlightsFor(shown)
}
/* From another control of the form. A menu that is open there has the key first. */
function onFormKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || (event.target as Element).closest('[aria-expanded="true"]')) return
  onKey(event)
}
onMounted(() => {
  element = root.value?.parentElement?.querySelector('textarea') ?? null
  placed = !!element && document.activeElement === element
  element?.addEventListener('focus', onFocus)
  element?.addEventListener('keydown', onKey, true)
  form = element?.form ?? null
  form?.addEventListener('keydown', onFormKey)
})
onBeforeUnmount(() => {
  element?.removeEventListener('focus', onFocus)
  element?.removeEventListener('keydown', onKey, true)
  form?.removeEventListener('keydown', onFormKey)
  hideHighlightsFor(shown)
})

let inserted = ''
watch(() => props.text, (text) => { if (text !== inserted) atEnd.value = false }, { flush: 'sync' })

function show(): void {
  const tabId = window.prksContextFromElement?.(root.value)?.tabId
  if (!element || !tabId || !record?.value) return
  shown = {
    tabId,
    element,
    opener: () => root.value?.querySelector('button'),
    record: record.value,
    name: props.name,
    plain: props.plain,
    text: toRef(props, 'text'),
    placed: () => placed,
    inserted: (at) => {
      inserted = element?.value ?? ''
      atEnd.value = at === 'end'
      placed = true
    },
  }
  showHighlightsFor(shown)
}
</script>

<template>
  <div ref="root" class="highlight-insert">
    <PrksButton v-if="record" icon="highlighter" variant="ghost" size="sm" data-prks-role="insert-highlight" data-prks-edit :disabled="disabled" @click="show">
      {{ t('highlights.panel.insertTool') }}
    </PrksButton>
    <PrksInlineMessage v-if="atEnd" status data-prks-role="highlight-at-end">{{ t('highlights.panel.atEndOfText') }}</PrksInlineMessage>
  </div>
</template>

<style scoped>
.highlight-insert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs) var(--space-sm);
  margin-block-start: var(--space-xs);
}
</style>
