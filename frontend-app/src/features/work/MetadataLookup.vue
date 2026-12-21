<script setup lang="ts">
import { t, type LiveText } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { requestFailureText } from '../../api/failure-text'
import { LOOKUP_FIELDS, LOOKUP_SERVICES, lookupMetadata, type LookupField, type LookupKind, type LookupResult } from '../../api/metadata-lookup'
import { lookupDateConflict, lookupRows } from './metadata-lookup'

/**
 * "Look up" for one DOI or ISBN field, and the review of what came back.
 * A click sends one request; nothing changes until Apply, which hands the
 * chosen values to the host editor's draft. The editor's own Save writes them.
 */
const props = defineProps<{
  kind: LookupKind
  /** The identifier as typed. */
  value: string
  /** The draft's current values, shown beside what the service found. */
  current: Partial<Record<LookupField, string>>
  /** The fields this editor can take; others are not offered. */
  accepts: readonly LookupField[]
  disabled?: boolean
  idPrefix: string
}>()

const emit = defineEmits<{
  apply: [values: Partial<Record<LookupField, string>>]
}>()

const runButton = ref<InstanceType<typeof PrksButton> | null>(null)
const busy = ref(false)
const error = shallowRef<string | LiveText>('')
const errorText = computed(() => (typeof error.value === 'function' ? error.value() : error.value))
const result = ref<LookupResult | null>(null)
const chosen = ref<Set<LookupField>>(new Set())
let controller: AbortController | null = null

const service = computed(() => LOOKUP_SERVICES[props.kind])
const label = computed(() => (props.kind === 'doi' ? 'DOI' : 'ISBN'))
/** The review follows the form: a row shows the field as it is now. */
const rows = computed(() => result.value
  ? lookupRows(result.value.fields, props.current, LOOKUP_FIELDS.filter((field) => props.accepts.includes(field)))
  : [])
const dateConflict = computed(() => lookupDateConflict(rows.value, chosen.value, props.current))

// A field typed in after the answer came is no longer chosen: replacing it takes a new choice.
watch(() => LOOKUP_FIELDS.map((field) => props.current[field] ?? ''), (now, before) => {
  const next = new Set(chosen.value)
  LOOKUP_FIELDS.forEach((field, index) => {
    if (now[index] !== before[index]) next.delete(field)
  })
  if (next.size !== chosen.value.size) chosen.value = next
})

async function run(): Promise<void> {
  if (busy.value || !props.value.trim()) return
  controller?.abort()
  const mine = new AbortController()
  controller = mine
  busy.value = true
  error.value = ''
  result.value = null
  try {
    const found = await lookupMetadata(props.kind, props.value, mine.signal)
    if (mine.signal.aborted) return
    result.value = found
    chosen.value = new Set(rows.value.filter((row) => row.preselected).map((row) => row.field))
    const name = service.value.name
    if (!rows.value.length) error.value = () => t('work.lookup.nothing', { service: name })
  } catch (caught) {
    if (mine.signal.aborted) return
    error.value = requestFailureText(caught, () => t('work.lookup.offline'))
  } finally {
    if (controller === mine) busy.value = false
  }
}

/** An answer, or a review, is for the identifier it was asked with: a new one drops both. */
function forget(): void {
  controller?.abort()
  controller = null
  busy.value = false
  error.value = ''
  close()
}

watch(() => [props.kind, props.value.trim()], forget)

function toggle(field: LookupField, on: boolean): void {
  const next = new Set(chosen.value)
  if (on) next.add(field)
  else next.delete(field)
  chosen.value = next
}

function apply(): void {
  if (props.disabled || dateConflict.value) return
  const values: Partial<Record<LookupField, string>> = {}
  for (const row of rows.value) if (chosen.value.has(row.field)) values[row.field] = row.found
  emit('apply', values)
  dismiss()
}

function dismiss(): void {
  close()
  void nextTick(() => runButton.value?.focus())
}

function close(): void {
  result.value = null
  chosen.value = new Set()
}

onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div class="prks-metadata-lookup" :data-metadata-lookup="kind">
    <PrksButton
      ref="runButton"
      icon="search"
      size="sm"
      :disabled="disabled || !value.trim()"
      :busy="busy"
      :busy-label="t('work.lookup.busy')"
      :aria-describedby="`${idPrefix}-lookup-${kind}-note`"
      :data-metadata-lookup-run="kind"
      @click="run"
    >{{ t('work.lookup.run', { kind: label }) }}</PrksButton>
    <span :id="`${idPrefix}-lookup-${kind}-note`" class="prks-field__help prks-metadata-lookup__note">
      {{ t('work.lookup.note', service) }}
    </span>
    <PrksInlineMessage v-if="errorText" tone="error" status data-metadata-lookup-error>{{ errorText }}</PrksInlineMessage>
    <div
      v-if="result && rows.length"
      class="prks-metadata-lookup__review"
      role="group"
      :aria-label="t('work.lookup.review', { service: service.name, kind: label })"
      data-metadata-lookup-review
    >
      <p class="meta-row">{{ t('work.lookup.intro', { service: service.name }) }}</p>
      <ul class="prks-metadata-lookup__rows">
        <li v-for="row in rows" :key="row.field" class="prks-metadata-lookup__row" :data-metadata-lookup-field="row.field">
          <label class="prks-metadata-lookup__choice">
            <input
              type="checkbox"
              :checked="chosen.has(row.field)"
              :disabled="disabled"
              :aria-labelledby="`${idPrefix}-${kind}-${row.field}-name ${idPrefix}-${kind}-${row.field}-found`"
              :aria-describedby="`${idPrefix}-${kind}-${row.field}-current`"
              @change="toggle(row.field, ($event.target as HTMLInputElement).checked)"
            >
            <span :id="`${idPrefix}-${kind}-${row.field}-name`" class="prks-metadata-lookup__name">{{ row.label }}</span>
            <span :id="`${idPrefix}-${kind}-${row.field}-found`" class="prks-metadata-lookup__found">{{ row.found }}</span>
            <span :id="`${idPrefix}-${kind}-${row.field}-current`" class="prks-metadata-lookup__current">
              {{ row.current ? t('work.lookup.now', { value: row.current }) : t('work.lookup.nowEmpty') }}
            </span>
          </label>
        </li>
      </ul>
      <PrksInlineMessage v-if="dateConflict" tone="warning" status data-metadata-lookup-conflict>
        {{ t('work.lookup.conflict', { year: dateConflict.year || t('work.lookup.empty'), date: dateConflict.published_date || t('work.lookup.empty') }) }}
      </PrksInlineMessage>
      <div class="prks-form-actions form-actions">
        <PrksButton variant="primary" size="sm" :disabled="disabled || !chosen.size || !!dateConflict" data-metadata-lookup-apply @click="apply">{{ t('work.lookup.copy', { count: chosen.size }) }}</PrksButton>
        <PrksButton size="sm" data-metadata-lookup-discard @click="dismiss">{{ t('work.lookup.discard') }}</PrksButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.prks-metadata-lookup {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  margin-top: var(--space-xs);
}

.prks-metadata-lookup__review {
  flex-basis: 100%;
  container-type: inline-size;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-sm);
}

.prks-metadata-lookup__review > .meta-row {
  margin: 0 0 var(--space-sm);
}

.prks-metadata-lookup__rows {
  list-style: none;
  margin: 0;
  padding: 0;
}

.prks-metadata-lookup__row + .prks-metadata-lookup__row {
  border-top: 1px solid var(--border);
}

.prks-metadata-lookup__choice {
  display: grid;
  grid-template-columns: 1.125rem minmax(0, 1fr);
  align-items: center;
  gap: var(--space-xs) var(--space-sm);
  padding: var(--space-sm);
  overflow-wrap: anywhere;
  cursor: pointer;
}

.prks-metadata-lookup__choice:has(:checked) {
  background: var(--surface-selected);
}

.prks-metadata-lookup__choice:has(:focus-visible) {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}

.prks-metadata-lookup__choice:has(:disabled) {
  cursor: default;
}

/* Override text-field sizing and center the box on the field name. */
.prks-metadata-lookup__choice input[type="checkbox"] {
  width: 1.125rem;
  height: 1.125rem;
  min-height: 0;
  margin: 0;
  padding: 0;
  accent-color: var(--accent-strong);
}

.prks-metadata-lookup__name {
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
}

.prks-metadata-lookup__found,
.prks-metadata-lookup__current {
  grid-column: 2;
  font-weight: 400;
  line-height: var(--line-compact);
}

.prks-metadata-lookup__found {
  font-size: var(--text-md);
  color: var(--text-primary);
}

.prks-metadata-lookup__current {
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

@container (min-width: 32rem) {
  .prks-metadata-lookup__choice {
    grid-template-columns: 1.125rem minmax(6rem, 22%) minmax(0, 1fr) minmax(0, 1fr);
  }
  .prks-metadata-lookup__found,
  .prks-metadata-lookup__current {
    grid-column: auto;
  }
}

@media (any-pointer: coarse), (max-width: 900px) {
  .prks-metadata-lookup__choice {
    min-height: 44px;
  }
  .prks-metadata-lookup :deep(.prks-btn) {
    min-height: 44px;
    white-space: normal;
  }
}
</style>
