<script setup lang="ts">
/** The source "DOI or ISBN": one request for the details of a file that has no PDF yet (#2344). */
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import type { AlikeWork } from '../../../api/works-alike'
import { LOOKUP_SERVICES, type LookupResult } from '../../../api/metadata-lookup'
import PrksButton from '../../../components/PrksButton.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import { readIdentifier } from '../../../domain/identifiers'
import { t, type LiveText } from '../../../i18n'
import { askFailure, askFor, foundFacts, kindLabel } from '../../add-by-identifier/ask'

const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{
  /** The field holds another DOI or ISBN, or none. */
  changed: [identifier: ReturnType<typeof readIdentifier>]
  found: [result: LookupResult]
  known: [works: readonly AlikeWork[]]
}>()

const typed = ref('')
const left = ref(false)
const busy = ref(false)
const failure = shallowRef<LiveText | null>(null)
const found = shallowRef<LookupResult | null>(null)
let request: AbortController | null = null

const identifier = computed(() => readIdentifier(typed.value))
const kind = computed(() => (identifier.value ? kindLabel(identifier.value) : ''))
const unreadable = computed(() => left.value && !!typed.value.trim() && !identifier.value)

function forget(): void {
  request?.abort()
  request = null
  busy.value = false
  failure.value = null
  found.value = null
}

function set(text: string): void {
  const before = JSON.stringify(identifier.value)
  typed.value = text
  left.value = false
  if (JSON.stringify(identifier.value) === before) return
  forget()
  emit('changed', identifier.value)
}

async function lookUp(): Promise<void> {
  const asked = identifier.value
  left.value = true
  if (!asked || busy.value || props.disabled) return
  forget()
  const mine = new AbortController()
  request = mine
  busy.value = true
  try {
    const answer = await askFor(asked, mine.signal)
    if (request !== mine) return
    if ('known' in answer) emit('known', answer.known)
    else {
      found.value = answer.found
      emit('found', answer.found)
    }
  } catch (error) {
    if (request === mine) failure.value = askFailure(error, asked)
  } finally {
    if (request === mine) busy.value = false
  }
}

onBeforeUnmount(() => request?.abort())
defineExpose({ set })
</script>

<template>
  <div class="prks-field">
    <label for="work-identifier">{{ t('identifier.field') }}</label>
    <div class="identifier-row">
      <input
        id="work-identifier"
        type="text"
        :value="typed"
        :placeholder="t('identifier.placeholder')"
        translate="no"
        autocomplete="off"
        spellcheck="false"
        aria-describedby="work-identifier-error work-identifier-note"
        :aria-invalid="unreadable ? 'true' : undefined"
        @input="set(($event.target as HTMLInputElement).value)"
        @blur="left = true"
        @keydown.enter.exact.prevent="lookUp"
      >
      <PrksButton icon="search" :disabled="disabled || !identifier" :busy="busy" :busy-label="t('work.lookup.busy')" data-identifier-look-up @click="lookUp">
        {{ t('identifier.lookUpShort') }}
      </PrksButton>
    </div>
    <p id="work-identifier-error" class="folder-field-error" :class="{ hidden: !unreadable }" role="alert">{{ unreadable ? t('identifier.unreadable') : '' }}</p>
    <p id="work-identifier-note" class="prks-field__help">
      {{ identifier ? t('identifier.asks', LOOKUP_SERVICES[identifier.kind]) : t('identifier.hint') }}
    </p>
    <div role="status">
      <PrksInlineMessage v-if="failure" tone="error" data-identifier-failure>{{ failure() }} {{ t('identifier.fillByHand') }}</PrksInlineMessage>
      <div v-else-if="found" class="identifier-found" data-identifier-found>
        <p class="identifier-found__heading">{{ t('identifier.foundBy', { kind }) }}</p>
        <strong>{{ found.fields.title }}</strong>
        <span>{{ foundFacts(found) }}</span>
        <span class="prks-field__help">{{ t('identifier.filled', { service: found.service.name }) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.identifier-row {
  display: flex;
  gap: var(--space-sm);
}
.identifier-row > input {
  flex: 1 1 0;
  min-width: 0;
}
.identifier-row > :deep(.prks-btn) { flex: none; }
.identifier-found {
  display: grid;
  gap: 2px;
  padding: var(--space-sm);
  border: 1px solid var(--border);
  background: var(--surface-muted);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.identifier-found__heading {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.identifier-found strong { font-size: var(--text-md); }

@media (max-width: 900px), (any-pointer: coarse) {
  .identifier-row > :deep(.prks-btn),
  .identifier-row > input { min-height: 44px; }
}
</style>
