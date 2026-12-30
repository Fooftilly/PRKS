<script setup lang="ts">
import { onBeforeUnmount, reactive, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import { copyCitation, type CopiedCitation } from './copy'

const props = defineProps<{
  workId: string
  /** The file's own style id, or '' for the Library's default. */
  workStyle: string
}>()

const busy = reactive<Record<CopiedCitation, boolean>>({ formatted: false, bibtex: false })
const copied = ref<CopiedCitation | ''>('')
const problem = ref('')
let attempt = 0
let timer = 0

function reset(): void {
  attempt += 1
  window.clearTimeout(timer)
  copied.value = problem.value = ''
}

async function copy(kind: CopiedCitation): Promise<void> {
  if (busy[kind]) return
  reset()
  const own = attempt
  busy[kind] = true
  const refused = await copyCitation(props.workId, props.workStyle, kind)
  busy[kind] = false
  if (own !== attempt) return
  problem.value = refused
  if (refused) return
  copied.value = kind
  timer = window.setTimeout(() => { copied.value = '' }, 2500)
}

const BUTTONS = [
  { kind: 'formatted', label: 'citations.button', name: 'citations.copy' },
  { kind: 'bibtex', label: 'citations.bibtexButton', name: 'work.panel.copyBibtex' },
] as const

watch(() => props.workId, reset)
onBeforeUnmount(reset)
</script>

<template>
  <div class="cite-buttons">
    <PrksButton
      v-for="{ kind, label, name } in BUTTONS" :key="kind"
      :icon="copied === kind ? 'check' : 'copy'" :data-prks-cite="kind"
      :title="t(name)" :aria-label="copied === kind ? t('common.status.copied') : t(name)"
      :aria-disabled="busy[kind] ? 'true' : undefined" @click="copy(kind)"
    >{{ copied === kind ? t('common.status.copied') : t(label) }}</PrksButton>
  </div>
  <span class="prks-sr-only" role="status">{{ copied ? t('common.status.copied') : '' }}</span>
  <PrksInlineMessage v-if="problem" tone="error" status>{{ problem }}</PrksInlineMessage>
</template>

<style scoped>
.cite-buttons {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 6.25rem), 1fr));
  gap: var(--space-sm);
  margin-block-start: var(--space-sm);
}
.cite-buttons > :deep(.prks-btn) {
  min-width: 0;
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .cite-buttons > :deep(.prks-btn) { min-height: 44px; }
}
</style>
