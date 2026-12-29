<script setup lang="ts">
/** What only a file on paper has: its place, and the day a borrowed copy goes back (#2345). */
import { nextTick, ref } from 'vue'
import { t } from '../../../i18n'
import { setFieldValue } from '../dom'
import PlaceSuggestions from '../../work/PlaceSuggestions.vue'
import { useNewFileState } from './state'

const props = defineProps<{ disabled: boolean; onDateLeft: () => void }>()
const state = useNewFileState()
const place = ref('')

function pick(chosen: string): void {
  setFieldValue('work-copy-place', chosen)
  place.value = chosen
  void nextTick(() => document.getElementById('work-copy-place')?.focus())
}

function reset(): void {
  setFieldValue('work-copy-place', '')
  setFieldValue('work-borrowed-until', '')
  place.value = ''
}
defineExpose({ reset })
</script>

<template>
  <div class="form-grid-2 prks-create-grid new-file-paper">
    <div class="prks-field">
      <label for="work-copy-place">{{ t('work.paper.place') }}</label>
      <input
        id="work-copy-place" type="text" maxlength="200" autocomplete="off" :placeholder="t('work.paper.placePlaceholder')"
        @input="place = ($event.target as HTMLInputElement).value"
      >
      <PlaceSuggestions :typed="place" :disabled="disabled" @pick="pick" />
    </div>
    <div class="prks-field">
      <label for="work-borrowed-until">{{ t('work.paper.borrowedUntil') }}</label>
      <input
        id="work-borrowed-until" type="text" inputmode="numeric" autocomplete="off" :placeholder="t('createForms.newFile.datePlaceholder')"
        aria-describedby="work-borrowed-until-help work-borrowed-until-error" :aria-invalid="state.errors.borrowed ? 'true' : undefined"
        @input="state.errors.borrowed = ''" @blur="props.onDateLeft"
      >
      <p id="work-borrowed-until-help" class="prks-field__help">{{ t('work.paper.borrowedHelp') }}</p>
      <p id="work-borrowed-until-error" class="folder-field-error" :class="{ hidden: !state.errors.borrowed }" data-prks-field-error="work-borrowed-until" role="alert">{{ state.errors.borrowed }}</p>
    </div>
  </div>
</template>

<style scoped>
.new-file-paper { margin-top: var(--space-xs); }
</style>
