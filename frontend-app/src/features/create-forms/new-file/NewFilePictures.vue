<script setup lang="ts">
/** The pictures of a new source: their order, before anything is sent. */
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import { t, type LiveText } from '../../../i18n'
import { picturesOf } from '../../pictures/add'
import { browserShows } from '../../pictures/formats'
import { moved } from '../../pictures/pages'
import PageStrip from '../../pictures/PageStrip.vue'
import { useNewFileState } from './state'

const state = useNewFileState()
const { pictures, busy } = state
const current = ref('')
const refused = shallowRef<LiveText | null>(null)

/** Each file has one address and one name for the list, as long as it is in it. */
const held = new Map<File, { id: string; name: string; src: string | null }>()
let last = 0
const rows = computed(() => pictures.value.map((file) => {
  const one = held.get(file) ?? { id: `picture-${++last}`, name: file.name, src: browserShows(file.type) ? URL.createObjectURL(file) : null }
  held.set(file, one)
  return one
}))
function forget(kept: readonly File[]): void {
  for (const [file, { src }] of held) {
    if (kept.includes(file)) continue
    if (src) URL.revokeObjectURL(src)
    held.delete(file)
  }
}
watch(pictures, (now) => {
  forget(now)
  if (!rows.value.some(({ id }) => id === current.value)) current.value = rows.value[0]?.id ?? ''
}, { immediate: true })
let gone = false
onBeforeUnmount(() => {
  gone = true
  forget([])
})

const at = computed(() => rows.value.findIndex(({ id }) => id === current.value))

function move(from: number, to: number): void {
  pictures.value = moved(pictures.value, from, to)
}
function remove(): void {
  const next = rows.value[at.value + 1] ?? rows.value[at.value - 1]
  pictures.value = pictures.value.filter((_, index) => index !== at.value)
  current.value = next?.id ?? ''
}
async function add(files: readonly File[]): Promise<void> {
  const opening = state.currentOpening()
  const { pictures: more, others } = await picturesOf(files)
  // The draft outlives this list: the window can be open for another source by now.
  if (gone || !state.isOpening(opening)) return
  refused.value = others.length ? () => t('pictures.notPictures', { count: others.length, name: others[0]!.name }) : null
  if (!others.length) pictures.value = [...pictures.value, ...more]
}
defineExpose({ add })
</script>

<template>
  <div class="new-file-pictures">
    <PageStrip :pages="rows" :current="current" editable :busy="busy" @open="current = $event" @move="move" @add="add" />
    <div v-if="rows.length > 1" class="new-file-pictures__order" role="group" :aria-label="t('pictures.pageNamed', { page: at + 1, name: rows[at]?.name ?? '' })">
      <span class="prks-field__help" role="status">{{ t('pictures.pageNamed', { page: at + 1, name: rows[at]?.name ?? '' }) }}</span>
      <PrksButton size="sm" icon="arrow-left" :disabled="busy || at < 1" data-picture-earlier @click="move(at, at - 1)">{{ t('pictures.moveEarlier') }}</PrksButton>
      <PrksButton size="sm" icon="arrow-right" :disabled="busy || at === rows.length - 1" data-picture-later @click="move(at, at + 1)">{{ t('pictures.moveLater') }}</PrksButton>
      <PrksButton size="sm" icon="x" :disabled="busy" data-picture-remove @click="remove">{{ t('pictures.leaveOut') }}</PrksButton>
    </div>
    <p v-if="refused" class="folder-field-error" role="alert">{{ refused() }}</p>
  </div>
</template>

<style scoped>
.new-file-pictures { min-width: 0; border: 1px solid var(--border); }
.new-file-pictures__order { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); padding: var(--space-xs) var(--space-sm); border-top: 1px solid var(--border); }
.new-file-pictures__order > span { flex: 1 1 10rem; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.new-file-pictures > p { margin: 0; padding: var(--space-xs) var(--space-sm); }
</style>
