<script setup lang="ts">
/**
 * The portrait of a Person in a form: choose, drop or paste a picture, see it,
 * replace it or take it away. It holds the change; the form's save sends it.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { t, type LiveText } from '../../../i18n'
import PrksButton from '../../../components/PrksButton.vue'
import PrksIcon from '../../../components/PrksIcon.vue'
import { carriesFiles, droppedPicture, PICTURE_TYPES, pictureRefusal, type PortraitChange } from './picture'

const props = defineProps<{
  inputId: string
  /** The portrait the Person has now; empty for none. */
  src: string
  connected: boolean
  /** The form is being saved, so a new choice would be lost. */
  saving?: boolean
  /** The form has no room beside the box: its buttons go under the picture. */
  small?: boolean
}>()
const change = defineModel<PortraitChange | null>({ required: true })
const error = defineModel<string | LiveText>('error', { required: true })

const emit = defineEmits<{
  /** The browser cannot show the chosen picture; the form takes back what the choice replaced. */
  unreadable: []
}>()

const input = ref<HTMLInputElement | null>(null)
const over = ref(false)
const preview = ref('')

watch(change, (next) => {
  if (preview.value) URL.revokeObjectURL(preview.value)
  preview.value = next?.kind === 'picture' ? URL.createObjectURL(next.file) : ''
}, { immediate: true })
onBeforeUnmount(() => {
  if (preview.value) URL.revokeObjectURL(preview.value)
})

const shown = computed(() => (change.value ? preview.value : props.src))
const usable = computed(() => props.connected && !props.saving)

function take(file: File | null): void {
  over.value = false
  if (!file || !usable.value) return
  const refusal = pictureRefusal(file)
  error.value = refusal ?? ''
  if (!refusal) change.value = { kind: 'picture', file }
}

function onChosen(event: Event): void {
  const field = event.target as HTMLInputElement
  take(field.files?.[0] ?? null)
  // The same file can be chosen again after Remove.
  field.value = ''
}

function onDrag(event: DragEvent): void {
  if (!carriesFiles(event)) return
  event.preventDefault()
  over.value = usable.value
}

function onDrop(event: DragEvent): void {
  if (!carriesFiles(event)) return
  event.preventDefault()
  take(droppedPicture(event))
}

function onUnreadable(): void {
  if (change.value?.kind !== 'picture') return
  emit('unreadable')
  change.value = null
  error.value = () => t('people.portrait.unreadable')
}

function remove(): void {
  error.value = ''
  change.value = props.src ? { kind: 'remove' } : null
}

defineExpose({ take, focus: () => input.value?.focus() })
</script>

<template>
  <div class="portrait-box" :class="{ 'portrait-box--small': small }">
    <label
      class="portrait-box__drop"
      :class="{ 'portrait-box__drop--over': over, 'portrait-box__drop--filled': shown, 'portrait-box__drop--off': !usable }"
      :title="connected ? undefined : t('people.portrait.offline')"
      @dragenter="onDrag"
      @dragover="onDrag"
      @dragleave="over = false"
      @drop="onDrop"
    >
      <input
        :id="inputId"
        ref="input"
        type="file"
        class="portrait-box__input"
        :accept="PICTURE_TYPES.join(',')"
        :disabled="!usable"
        :aria-label="shown ? t('people.portrait.replaceLabel') : t('people.portrait.addLabel')"
        @change="onChosen"
      >
      <!-- Tells the unsaved-changes check of a dialog that a picture is held. -->
      <input type="hidden" :name="`${inputId}-held`" :value="change ? change.kind : ''">
      <img v-if="shown" class="portrait-box__picture" :src="shown" alt="" @error="onUnreadable">
      <template v-else>
        <PrksIcon name="image-plus" size="nav" />
        <span class="portrait-box__text">{{ connected ? t('people.portrait.dropOrPaste') : t('people.portrait.offlineShort') }}</span>
      </template>
    </label>
    <div v-if="shown || !small" class="portrait-box__actions">
      <PrksButton v-if="!small" size="sm" icon="image-plus" :disabled="!usable" @click="input?.click()">
        {{ shown ? t('people.portrait.replace') : t('people.portrait.choose') }}
      </PrksButton>
      <PrksButton
        v-if="shown"
        size="sm"
        variant="ghost"
        :disabled="saving || (!usable && !change)"
        :aria-label="t('people.portrait.removeLabel')"
        @click="remove"
      >{{ t('common.action.remove') }}</PrksButton>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.portrait-box {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-md);
}
.portrait-box--small {
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: center;
  gap: 0;
}
.portrait-box__drop {
  position: relative;
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-xs);
  width: 132px;
  height: 160px;
  padding: var(--space-xs);
  border: 1px dashed var(--border-strong);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-normal);
  text-align: center;
  cursor: pointer;
}
.portrait-box--small .portrait-box__drop {
  width: 72px;
  height: 72px;
  gap: 2px;
}
.portrait-box__drop:hover:not(.portrait-box__drop--off) { color: var(--text-primary); }
.portrait-box__drop--over { border-color: var(--accent); background: var(--surface-muted); }
.portrait-box__drop--filled { padding: 0; border-style: solid; }
.portrait-box__drop--off { cursor: not-allowed; }
.portrait-box__drop:focus-within {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
.portrait-box .portrait-box__input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  min-height: 0;
  opacity: 0;
  cursor: inherit;
}
.portrait-box__picture {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.portrait-box__actions {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-xs);
}
</style>
