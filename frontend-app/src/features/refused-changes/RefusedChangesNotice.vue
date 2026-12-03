<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { refusedForRoute, type RefusedOperation } from './select'

const props = defineProps<{
  route: string
}>()

const SHOWN = 3

const operations = ref<readonly RefusedOperation[]>([])
let reads = 0
let stop: (() => void) | null = null

async function read(): Promise<void> {
  const store = window.prksSync?.store
  if (!store || typeof store.listOperations !== 'function') return
  const mine = ++reads
  let rows: unknown
  try {
    rows = await store.listOperations()
  } catch {
    return
  }
  if (mine === reads) operations.value = Array.isArray(rows) ? (rows as RefusedOperation[]) : []
}

const refused = computed(() => refusedForRoute(props.route, operations.value))

const lines = computed(() =>
  refused.value.slice(0, SHOWN).map((op) => {
    const change = window.prksRefusedChange?.(op)
    const what = (change?.what || op.operation) + '.'
    return { id: op.op_id, text: change?.why ? what + ' ' + change.why : what }
  }),
)

const more = computed(() => Math.max(0, refused.value.length - SHOWN))

function openDiagnostics(): void {
  window.openModal?.('settings-modal')
  const diag = document.querySelector('[data-prks-settings-category="diagnostics"]')
  if (diag instanceof HTMLElement) diag.click()
}

onMounted(() => {
  const sync = window.prksSync
  if (sync && typeof sync.subscribe === 'function') stop = sync.subscribe(() => void read())
  void read()
})

watch(
  () => props.route,
  () => void read(),
)

onBeforeUnmount(() => {
  reads += 1
  stop?.()
})
</script>

<template>
  <div class="prks-refused-changes" aria-live="polite" data-prks-role="refused-changes">
    <template v-if="lines.length">
      <p
        v-for="line in lines"
        :key="line.id"
        class="prks-inline-message prks-inline-message--error"
        data-prks-role="refused-change"
      >
        <span class="prks-status prks-status--danger">
          <span class="prks-status__dot" aria-hidden="true"></span>Not saved
        </span>
        {{ line.text }}
      </p>
      <p v-if="more" class="prks-inline-message prks-inline-message--error">
        {{ more }} more {{ more === 1 ? 'change was' : 'changes were' }} not saved.
      </p>
      <button
        type="button"
        class="prks-btn prks-btn--secondary prks-btn--sm"
        data-prks-role="refused-changes-review"
        @click="openDiagnostics"
      >
        Review in Diagnostics
      </button>
    </template>
  </div>
</template>
