<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import HighlightInsert from '../highlights/HighlightInsert.vue'
import type { TextEditState } from './text-edit'

const props = defineProps<{
  state: TextEditState
  label: string
  /** The heading of the section, which names the field. */
  headingId: string
  help: string
  mayFocus: () => boolean
}>()
const draft = defineModel<string>({ required: true })
const emit = defineEmits<{ save: []; cancel: [] }>()

const id = newDomId()
const field = ref<HTMLTextAreaElement | null>(null)
const form = ref<HTMLFormElement | null>(null)

async function focusField(): Promise<void> {
  await nextTick()
  if (props.mayFocus()) field.value?.focus()
}
onMounted(() => {
  field.value?.setSelectionRange(draft.value.length, draft.value.length)
  void focusField()
  // Added after the listener of the highlights list, which takes the first Escape.
  form.value?.addEventListener('keydown', onEscape)
})
watch(() => props.state.busy, (busy) => { if (!busy) void focusField() })

function onEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
  event.preventDefault()
  emit('cancel')
}
function onSaveKey(event: KeyboardEvent): void {
  if (event.isComposing || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
  event.preventDefault()
  form.value?.requestSubmit()
}
</script>

<template>
  <form ref="form" class="prks-arg-form form-pane" data-prks-role="research-text-form" @submit.prevent="emit('save')">
    <PrksInlineMessage v-if="state.again" tone="error" status data-prks-role="research-text-message">{{ state.message }}</PrksInlineMessage>
    <div class="prks-field">
      <textarea
        ref="field"
        v-model="draft"
        class="textarea-md"
        rows="8"
        :readonly="state.busy"
        :aria-labelledby="headingId"
        :aria-describedby="`${id}-help`"
        @keydown="onSaveKey"
      ></textarea>
      <p :id="`${id}-help`" class="prks-field__help">{{ help }}</p>
      <HighlightInsert :text="draft" :name="label" :disabled="state.busy" />
    </div>
    <p class="prks-arg-form__actions">
      <PrksButton icon="x" data-prks-role="research-text-cancel" :disabled="state.busy" @click="emit('cancel')">
        {{ t('common.action.cancel') }}
      </PrksButton>
      <PrksButton icon="check" type="submit" variant="primary" data-prks-role="research-text-save" :busy="state.busy" :busy-label="t('common.status.saving')">
        {{ t('common.action.save') }}
      </PrksButton>
    </p>
  </form>
</template>
