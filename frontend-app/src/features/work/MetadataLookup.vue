<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { PrksApiError } from '../../api/http'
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

const busy = ref(false)
const error = ref('')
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
    if (!rows.value.length) error.value = `${service.value.name} found nothing that differs from this file.`
  } catch (caught) {
    if (mine.signal.aborted) return
    error.value = caught instanceof PrksApiError && caught.status > 0 && caught.message
      ? caught.message
      : 'The lookup needs a connection to PRKS. Nothing was changed.'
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
  close()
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
      size="sm"
      :disabled="disabled || !value.trim()"
      :busy="busy"
      busy-label="Looking up…"
      :aria-describedby="`${idPrefix}-lookup-${kind}-note`"
      :data-metadata-lookup-run="kind"
      @click="run"
    >Look up {{ label }}</PrksButton>
    <span :id="`${idPrefix}-lookup-${kind}-note`" class="prks-field__help prks-metadata-lookup__note">
      Asks {{ service.name }} ({{ service.host }}) once, from PRKS.
    </span>
    <PrksInlineMessage v-if="error" tone="error" status data-metadata-lookup-error>{{ error }}</PrksInlineMessage>
    <div
      v-if="result && rows.length"
      class="prks-metadata-lookup__review"
      role="group"
      :aria-label="`${service.name} record for this ${label}`"
      data-metadata-lookup-review
    >
      <p class="meta-row">{{ service.name }} has this record. Choose the fields to copy into the form; nothing is saved until you save the form.</p>
      <ul class="prks-metadata-lookup__rows">
        <li v-for="row in rows" :key="row.field" class="prks-metadata-lookup__row" :data-metadata-lookup-field="row.field">
          <label class="prks-metadata-lookup__choice">
            <input type="checkbox" :checked="chosen.has(row.field)" :disabled="disabled" @change="toggle(row.field, ($event.target as HTMLInputElement).checked)">
            <span class="prks-metadata-lookup__name">{{ row.label }}</span>
          </label>
          <span class="prks-metadata-lookup__found">{{ row.found }}</span>
          <span class="prks-metadata-lookup__current">{{ row.current ? `Now: ${row.current}` : 'Now empty' }}</span>
        </li>
      </ul>
      <PrksInlineMessage v-if="dateConflict" tone="warning" status data-metadata-lookup-conflict>
        This choice leaves Year {{ dateConflict.year || 'empty' }} and Published Date {{ dateConflict.published_date || 'empty' }}, which disagree. Choose a matching pair to copy.
      </PrksInlineMessage>
      <div class="prks-form-actions form-actions">
        <PrksButton variant="primary" size="sm" :disabled="disabled || !chosen.size || !!dateConflict" data-metadata-lookup-apply @click="apply">Copy {{ chosen.size }} {{ chosen.size === 1 ? 'field' : 'fields' }}</PrksButton>
        <PrksButton size="sm" data-metadata-lookup-discard @click="close">Discard</PrksButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.prks-metadata-lookup {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-sm);
  margin-top: var(--space-xs);
}

.prks-metadata-lookup__review {
  flex-basis: 100%;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: var(--space-sm);
}

.prks-metadata-lookup__rows {
  list-style: none;
  margin: 0 0 var(--space-sm);
  padding: 0;
  display: grid;
  gap: var(--space-sm);
}

.prks-metadata-lookup__row {
  display: grid;
  min-width: 0;
}

.prks-metadata-lookup__choice {
  display: flex;
  align-items: baseline;
  gap: var(--space-sm);
}

/* The form's text-input sizing must not reach the checkbox. */
.prks-metadata-lookup__choice input {
  width: auto;
  min-height: 0;
  margin: 0.2em 0 0;
  padding: 0;
  accent-color: var(--accent);
}

.prks-metadata-lookup__name {
  font-size: var(--text-sm);
  font-weight: 600;
}

.prks-metadata-lookup__found,
.prks-metadata-lookup__current {
  padding-left: calc(13px + var(--space-sm));
  overflow-wrap: anywhere;
}

.prks-metadata-lookup__current {
  color: var(--text-tertiary);
  font-size: var(--text-xs);
}
</style>
