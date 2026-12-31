<script setup lang="ts">
/** Gives the pages of a source at a library to a file that has none. */
import { onMounted, ref, shallowRef } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'
import { giveLibraryPages, PagesNotKnown, pagesArrived, triedManifests } from './tried-manifests'

const props = defineProps<{
  workId: string
  /** No event: an event of a form that was closed during the request reaches nobody. */
  added: (workId: string) => void
}>()

const fieldId = newDomId()
const field = ref<HTMLInputElement | null>(null)
const address = ref(triedManifests.get(props.workId) ?? '')
const busy = ref(false)
const problem = shallowRef<LiveText | null>(null)

const PROBLEMS: Record<string, LiveText> = {
  IIIF_COLLECTION: () => t('pictures.library.several'),
  IIIF_UNAVAILABLE: () => t('pictures.library.silent'),
  WORK_HAS_FILE: () => t('work.pdfFile.hasFile'),
}

let notKnown = false
useConnected(() => {
  if (!notKnown || busy.value) return
  const { workId, added } = props
  void pagesArrived(workId).then((arrived) => {
    notKnown = false
    if (!arrived) return
    triedManifests.delete(workId)
    added(workId)
  }, () => {})
})

async function add(): Promise<void> {
  if (busy.value) return
  const url = address.value.trim()
  if (!url) return field.value?.focus()
  const { workId, added } = props
  busy.value = true
  problem.value = null
  notKnown = false
  try {
    await giveLibraryPages(workId, url)
    added(workId)
  } catch (error) {
    notKnown = error instanceof PagesNotKnown
    const code = error instanceof PrksApiError ? error.code ?? '' : ''
    problem.value = PROBLEMS[code] ?? (code.startsWith('IIIF_') ? () => t('pictures.library.noManifest') : requestFailureText(notKnown ? (error as Error).cause : error, () => t('work.pdfFile.noAnswer')))
  } finally {
    busy.value = false
  }
}
onMounted(() => field.value?.focus())
</script>

<template>
  <form class="library-address" data-library-address @submit.prevent="add">
    <PrksField :for-id="fieldId" :label="t('pictures.library.addressLabel')" :help="t('pictures.library.addressHint')">
      <input :id="fieldId" ref="field" v-model="address" type="text" inputmode="url" class="prks-input" maxlength="4096" translate="no" autocomplete="off" autocapitalize="off" spellcheck="false">
    </PrksField>
    <PrksButton type="submit" variant="primary" :busy="busy" :busy-label="t('pictures.library.adding')">{{ t('pictures.library.addPages') }}</PrksButton>
    <PrksInlineMessage v-if="problem" tone="error" status>{{ problem() }}</PrksInlineMessage>
  </form>
</template>

<style scoped>
.library-address { display: grid; justify-items: start; gap: var(--space-sm); text-align: start; }
.library-address > :first-child, .library-address > :last-child { justify-self: stretch; }
.library-address > .prks-btn { justify-self: start; }
</style>
