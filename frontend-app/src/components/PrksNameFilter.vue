<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../i18n'
import PrksIcon from './PrksIcon.vue'
import PrksIconButton from './PrksIconButton.vue'

defineProps<{ inputId: string; label?: string; placeholder?: string; maxlength?: number }>()
const filter = defineModel<string>({ required: true })
const emit = defineEmits<{ submit: []; restored: [] }>()
const input = ref<HTMLInputElement | null>(null)

function clear(): void {
  filter.value = ''
  input.value?.focus()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented) return
  if (event.key === 'Escape' && filter.value) {
    event.preventDefault()
    event.stopPropagation()
    clear()
  } else if (event.key === 'Enter' && !event.repeat) {
    event.preventDefault()
    emit('submit')
  }
}
</script>

<template>
  <div class="prks-name-filter">
    <PrksIcon name="search" size="nav" />
    <input
      :id="inputId"
      ref="input"
      v-model="filter"
      type="search"
      class="prks-input"
      autocomplete="off"
      :maxlength="maxlength"
      :placeholder="placeholder || t('aliases.filter')"
      :aria-label="label || t('aliases.filter')"
      @keydown="onKeydown"
      @prks-filter-restored="emit('restored')"
    >
    <PrksIconButton
      v-if="filter"
      :id="`${inputId}-clear`"
      variant="ghost"
      :label="t('common.clearSearch')"
      :title="t('common.clearSearch')"
      @click="clear"
    >
      <PrksIcon name="x" size="nav" />
    </PrksIconButton>
  </div>
</template>
