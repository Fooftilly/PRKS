<script lang="ts">
/** What stands in place of the PDF. `works-pdf.js` sends it to the pane as `prks-pdf-problem`. */
export type PdfProblem =
  | { kind: 'locked'; unlock: (password: string) => Promise<boolean> }
  | { kind: 'damaged' | 'failed'; file: string }
</script>

<script setup lang="ts">
import { nextTick, ref, shallowRef } from 'vue'
import { repairWorkPdf, replaceWorkPdf } from '../../../api/work-pdf'
import PrksButton from '../../../components/PrksButton.vue'
import PrksField from '../../../components/PrksField.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import PrksPictureState from '../../../components/PrksPictureState.vue'
import { t, type LiveText } from '../../../i18n'
import { pickedFile, usePdfFile } from './use-pdf-file'

const props = defineProps<{ workId: string; problem: PdfProblem }>()

const root = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const passwordField = ref<HTMLInputElement | null>(null)
const { blocked, working, failure, change, reload } = usePdfFile(() => props.workId, root, () => props.problem.kind === 'locked' ? '' : props.problem.file)

const password = ref('')
const opening = ref(false)
const passwordError = shallowRef<LiveText>(() => '')

async function open(): Promise<void> {
  if (props.problem.kind !== 'locked' || !password.value || opening.value) return
  opening.value = true
  passwordError.value = () => ''
  const pane = root.value?.parentElement
  try {
    if (await props.problem.unlock(password.value)) {
      password.value = ''
      // The form with the focus goes away.
      if (pane) {
        pane.tabIndex = -1
        pane.focus({ preventScroll: true })
      }
      return
    }
    passwordError.value = () => t('work.pdfFile.wrongPassword')
  } catch {
    passwordError.value = () => t('work.pdfFile.openFailed')
  } finally {
    opening.value = false
  }
  await nextTick()
  passwordField.value?.select()
}

const recovered = ref<number | null>(null)

async function repair(): Promise<void> {
  if (props.problem.kind === 'locked') return
  const { file } = props.problem
  let pages = 0
  if (await change('repair', async () => { pages = await repairWorkPdf(props.workId, file) })) recovered.value = pages
}

async function replace(file: File | null): Promise<void> {
  if (!file || props.problem.kind === 'locked') return
  const present = props.problem.file
  if (await change('replace', () => replaceWorkPdf(props.workId, file, present))) reload()
}
</script>

<template>
  <div ref="root" class="work-pdf-state work-pdf-state--cover" :data-prks-pdf-problem="problem.kind">
    <PrksPictureState v-if="problem.kind === 'locked'" picture="locked-page" :heading="t('work.pdfFile.locked')" :message="t('work.pdfFile.lockedHint')">
      <form class="work-pdf-state__form" @submit.prevent="open">
        <PrksField v-slot="{ describedBy }" :label="t('work.pdfFile.password')" :for-id="`pdf-password-${workId}`" :error="passwordError()">
          <input
            :id="`pdf-password-${workId}`" ref="passwordField" v-model="password" class="prks-input" type="password" autocomplete="off"
            :aria-describedby="describedBy" :aria-invalid="passwordError() ? 'true' : undefined"
          >
        </PrksField>
        <PrksButton type="submit" variant="primary" :disabled="!password" :busy="opening">{{ t('work.pdfFile.open') }}</PrksButton>
      </form>
    </PrksPictureState>
    <PrksPictureState
      v-else-if="recovered !== null" picture="torn-page" joined
      :heading="t('work.pdfFile.repaired')" :message="t('work.pdfFile.recovered', { count: recovered })"
    >
      <PrksButton variant="primary" @click="reload">{{ t('work.pdfFile.show') }}</PrksButton>
    </PrksPictureState>
    <PrksPictureState
      v-else-if="problem.kind === 'damaged'" picture="torn-page" :heading="t('work.pdfFile.damaged')"
      :message="blocked ? t('work.pdfFile.damagedHintReader') : t('work.pdfFile.damagedHint')"
    >
      <template v-if="!blocked">
        <PrksButton variant="primary" :busy="working === 'repair'" :busy-label="t('work.pdfFile.repairing')" :disabled="!!working" @click="repair">{{ t('work.pdfFile.repair') }}</PrksButton>
        <PrksButton :busy="working === 'replace'" :busy-label="t('common.status.uploading')" :disabled="!!working" @click="picker?.click()">{{ t('work.pdfFile.replace') }}</PrksButton>
      </template>
      <a class="prks-btn prks-btn--secondary" :href="problem.file" download>{{ t('work.pdfFile.download') }}</a>
      <template v-if="blocked" #note>{{ blocked }}</template>
    </PrksPictureState>
    <PrksPictureState v-else picture="plug" :heading="t('work.pdfFile.failed')" :message="t('work.pdfFile.failedHint')">
      <PrksButton variant="primary" @click="reload">{{ t('routes.state.retry') }}</PrksButton>
      <a class="prks-btn prks-btn--secondary" :href="problem.file" download>{{ t('work.pdfFile.download') }}</a>
    </PrksPictureState>
    <PrksInlineMessage v-if="failure()" class="work-pdf-state__below" tone="error" status data-prks-pdf-file-error>{{ failure() }}</PrksInlineMessage>
    <input ref="picker" class="hidden" type="file" accept="application/pdf,.pdf" :aria-label="t('work.pdfFile.replace')" @change="replace(pickedFile($event))">
  </div>
</template>
