<script setup lang="ts">
/**
 * One feature dialog shell: header, title, close button, body and an
 * optional footer with Cancel, where the form teleports its save button.
 * ModalHost renders these for the create forms (#1036).
 *
 * The root keeps the classic `.modal` contract (`hidden` when closed, the
 * opening's `data-prks-open-generation`, `inert` while it prepares) and adds
 * `data-prks-dialog-ready` once the opening is prepared, its baseline taken
 * and its first field focused. These are reflected synchronously from
 * `dialogs.ts`, so code that reads the DOM right after `openModal` or
 * `closeModals` sees the new state at once.
 *
 * The form in the body registers its own opening steps with
 * `useDialogLifecycle`, which finds this dialog's id.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../components/PrksButton.vue'
import PrksIcon from '../components/PrksIcon.vue'
import PrksIconButton from '../components/PrksIconButton.vue'
import { t } from '../i18n'
import { dialogState, provideDialogId, registerDialog, unregisterDialog } from './dialogs'

const props = withDefaults(
  defineProps<{
    id: string
    title: string
    titleIcon?: string
    /** Extra classes on the dialog root, such as `modal-wide`. */
    dialogClass?: string
    bodyClass?: string
    /** Keep the header and focused field inside the visible area above the keyboard. */
    fitViewport?: boolean
    withFooter?: boolean
    /** Its save changes the Library, so a Reader gets no save in it. */
    edits?: boolean
  }>(),
  { dialogClass: '', bodyClass: '', withFooter: false },
)

// Fixed for the dialog's life: Vue never patches it again, and `reflect`
// owns `hidden` from mount on.
const rootClass = ['modal', props.dialogClass, props.fitViewport && 'modal--fit-viewport', 'hidden'].filter(Boolean).join(' ')

const root = ref<HTMLElement | null>(null)
const titleId = `${props.id}-title`

function reflect(): void {
  const el = root.value
  if (!el) return
  el.classList.toggle('hidden', dialogState.active !== props.id)
  const generation = dialogState.generations[props.id]
  if (generation != null) el.dataset.prksOpenGeneration = String(generation)
  else delete el.dataset.prksOpenGeneration
  el.toggleAttribute('inert', dialogState.inert[props.id] === true)
  if (dialogState.ready[props.id] === true) el.dataset.prksDialogReady = 'true'
  else delete el.dataset.prksDialogReady
}

registerDialog(props.id, props.edits)
provideDialogId(props.id)

watch(
  () => [
    dialogState.active === props.id,
    dialogState.generations[props.id],
    dialogState.inert[props.id],
    dialogState.ready[props.id],
  ],
  reflect,
  { flush: 'sync' },
)

const body = ref<HTMLElement | null>(null)
let observer: ResizeObserver | undefined
let contentObserver: MutationObserver | undefined
let revealFrame = 0

function revealField(): void {
  const field = document.activeElement
  if (!props.fitViewport || !(field instanceof HTMLElement) || !body.value?.contains(field)) return
  if (dialogState.active !== props.id) return
  const bounds = body.value.getBoundingClientRect()
  const rect = field.getBoundingClientRect()
  if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
    field.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  }
}

onMounted(() => {
  reflect()
  if (props.fitViewport && body.value && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(revealField)
    observer.observe(body.value)
  }
  if (props.fitViewport && body.value && typeof MutationObserver !== 'undefined') {
    // A body at its height limit does not resize when content above the focus grows.
    contentObserver = new MutationObserver(() => {
      if (revealFrame) return
      revealFrame = requestAnimationFrame(() => {
        revealFrame = 0
        revealField()
      })
    })
    contentObserver.observe(body.value, { childList: true, subtree: true, characterData: true })
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
  contentObserver?.disconnect()
  if (revealFrame) cancelAnimationFrame(revealFrame)
  unregisterDialog(props.id)
})

/** A form that was open when its member became a Reader keeps its text, and Enter does not save it. */
function holdSave(event: KeyboardEvent): void {
  if (!props.edits || event.key !== 'Enter' || !window.prksLibraryReadOnly?.()) return
  if (!(event.target instanceof HTMLInputElement) && !event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  event.stopPropagation()
}

function onClose(): void {
  window.requestModalClose?.('button')
}
</script>

<template>
  <div
    :id="id"
    ref="root"
    :class="rootClass"
    role="dialog"
    aria-modal="true"
    :aria-labelledby="titleId"
    data-prks-dialog=""
    :data-prks-edit-dialog="edits ? '' : undefined"
    @keydown.capture="holdSave"
  >
    <div class="modal-header">
      <h3 :id="titleId"><PrksIcon v-if="titleIcon" :name="titleIcon" size="nav" />{{ title }}</h3>
      <PrksIconButton class="close-btn" :label="t('components.dialog.close')" @click="onClose">&times;</PrksIconButton>
    </div>
    <div ref="body" :class="['modal-body', bodyClass]" @focusin="revealField">
      <slot />
    </div>
    <div
      v-if="withFooter"
      :id="`${id}-footer`"
      class="modal-footer modal-footer--sticky prks-form-actions"
    >
      <PrksButton :id="`${id}-cancel`" variant="secondary" @click="onClose">{{ t('common.action.cancel') }}</PrksButton>
    </div>
  </div>
</template>
