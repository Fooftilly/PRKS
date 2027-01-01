<script setup lang="ts">
/** The first lines of a text before it is saved: they show whether its letters are read correctly. */
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { prksApiDownload } from '../../api/http'
import { newDomId } from '../../components/dom-id'
import { t, type LiveText } from '../../i18n'
import { decodeText } from './decode'

const props = defineProps<{ source: File | string }>()

const LETTERS = 1500
/** Bytes. A file can be far larger than one that PRKS takes, and it is not refused yet. */
const SAMPLE = 1024 * 1024
const id = newDomId()
const read = shallowRef<{ start: string; encoding: string; cut: boolean } | null>(null)
const failure = shallowRef<LiveText | null>(null)
const old = computed(() => read.value && read.value.encoding !== 'utf-8' ? read.value.encoding.replace('windows', 'Windows').replace('utf', 'UTF').replace(/[bl]e$/, (end) => end.toUpperCase()) : '')

let ask: AbortController | null = null
watch(() => props.source, async (source) => {
  ask?.abort()
  const { signal } = ask = new AbortController()
  read.value = failure.value = null
  try {
    // One byte more tells that the text goes on.
    const file = typeof source === 'string' ? (await prksApiDownload(source, { signal, headers: { Range: `bytes=0-${SAMPLE}` } })).blob : source
    const bytes = new Uint8Array(await file.slice(0, SAMPLE + 1).arrayBuffer())
    const cut = bytes.length > SAMPLE
    const { text, encoding } = decodeText(bytes.subarray(0, SAMPLE), cut)
    if (!signal.aborted) read.value = { start: text.slice(0, LETTERS), encoding, cut }
  } catch (error) {
    if (!signal.aborted) failure.value = requestFailureText(error, () => t('moreFiles.notRead'))
  }
}, { immediate: true })
onBeforeUnmount(() => ask?.abort())
</script>

<template>
  <div class="text-preview" data-text-preview>
    <p v-if="failure" class="prks-field__help" role="status">{{ failure() }}</p>
    <template v-else-if="read">
      <p :id="id" class="prks-field__label">{{ t('addSource.text.start') }}</p>
      <pre class="text-preview__text" dir="auto" tabindex="0" role="region" :aria-labelledby="id">{{ read.start }}</pre>
      <p v-if="read.cut" class="prks-field__help" data-text-sample>{{ t('addSource.text.sample') }}</p>
      <p v-if="old" class="prks-field__help" data-text-encoding>{{ t('addSource.text.encoding', { encoding: old }) }}</p>
    </template>
  </div>
</template>

<style scoped>
.text-preview { margin-top: var(--space-sm); }
.text-preview .prks-field__label { margin: 0 0 var(--space-xs); }
.text-preview .prks-field__help { margin: var(--space-xs) 0 0; }
.text-preview__text { max-height: 12em; margin: 0; overflow: auto; padding: var(--space-sm); border: 1px solid var(--border); background: var(--surface); color: var(--text-primary); font: var(--text-sm)/1.5 var(--font-family-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
