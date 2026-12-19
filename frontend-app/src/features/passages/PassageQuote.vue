<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { t } from '../../i18n'
import { excerpt } from './model'

const props = defineProps<{ quote: string; name: string; pattern?: RegExp | null }>()
const preview = computed(() => excerpt(props.quote, 280))
// Use the original text for expansion and copying, even on a hit past the preview.
const hit = computed(() => {
  if (!props.pattern) return null
  const line = props.quote.replace(/\s+/g, ' ').trim()
  const match = props.pattern.exec(line)
  if (!match) return null
  const before = Array.from(line.slice(0, match.index))
  const after = Array.from(line.slice(match.index + match[0].length))
  return {
    before: (before.length > 88 ? '…' : '') + before.slice(-88).join(''),
    text: match[0],
    after: after.slice(0, 112).join('') + (after.length > 112 ? '…' : ''),
  }
})
// The whole quote keeps its own line breaks, so a space in the search matches any whitespace there.
const fullHit = computed(() => {
  if (!props.pattern) return null
  const match = new RegExp(props.pattern.source.replace(/ /g, '\\s+'), props.pattern.flags).exec(props.quote)
  if (!match) return null
  return { before: props.quote.slice(0, match.index), text: match[0], after: props.quote.slice(match.index + match[0].length) }
})
const truncatedHit = computed(() => hit.value && hit.value.before + hit.value.text + hit.value.after !== props.quote)
const expanded = ref(false)
const copied = ref<boolean | null>(null)
let timer: number | undefined
let attempt = 0

async function copyQuote(): Promise<void> {
  const current = ++attempt
  window.clearTimeout(timer)
  copied.value = null
  try {
    if (!window.prksCopyTextToClipboard) throw new Error('clipboard unavailable')
    await window.prksCopyTextToClipboard(props.quote)
    if (current !== attempt) return
    copied.value = true
  } catch {
    if (current !== attempt) return
    copied.value = false
  }
  timer = window.setTimeout(() => { copied.value = null }, 3000)
}

onBeforeUnmount(() => {
  attempt++
  window.clearTimeout(timer)
})
</script>

<template>
  <div class="passage-quote">
    <PrksButton
      class="passage-quote__copy"
      icon="copy"
      size="sm"
      variant="ghost"
      data-prks-role="copy-quote"
      :aria-label="t('passages.copyNamed', { name })"
      :compact-label="t('passages.copyQuote')"
      @click="copyQuote"
    />
    <details
      v-if="preview !== quote || truncatedHit"
      :open="expanded"
      @toggle="expanded = ($event.target as HTMLDetailsElement).open"
    >
      <summary class="meta-row">{{ expanded ? t('passages.less') : t('passages.wholeQuote') }}</summary>
      <blockquote class="passage-quote__full" data-prks-role="whole-quote"><template v-if="fullHit">{{ fullHit.before }}<mark>{{ fullHit.text }}</mark>{{ fullHit.after }}</template><template v-else>{{ quote }}</template></blockquote>
    </details>
    <blockquote class="passage-quote__preview">
      <template v-if="hit">{{ hit.before }}<mark>{{ hit.text }}</mark>{{ hit.after }}</template>
      <template v-else>{{ preview }}</template>
    </blockquote>
    <span aria-live="polite" class="meta-row">{{
      copied === null ? '' : copied ? t('common.status.copied') : t('common.status.copyFailed')
    }}</span>
  </div>
</template>

<style scoped>
.passage-quote {
  display: flow-root;
  overflow-wrap: anywhere;
}

.passage-quote .passage-quote__copy {
  float: inline-end;
  margin-inline-start: var(--space-xs);
}

.passage-quote blockquote {
  margin: 0;
  padding-inline-start: var(--space-sm);
  border-inline-start: 2px solid var(--border);
}

.passage-quote details[open] + .passage-quote__preview {
  display: none;
}

.passage-quote mark {
  background: var(--surface-selected);
  color: inherit;
  font-weight: 600;
}

.passage-quote__full {
  white-space: pre-wrap;
}

.passage-quote summary {
  cursor: pointer;
  line-height: var(--control-height-md);
}

@media (max-width: 900px), (any-pointer: coarse) {
  .passage-quote summary { line-height: 44px; }
  .passage-quote .passage-quote__copy { min-height: 44px; min-width: 44px; }
}
</style>
