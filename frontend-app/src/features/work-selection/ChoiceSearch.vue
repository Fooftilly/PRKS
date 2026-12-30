<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../../i18n'
import PrksIcon from '../../components/PrksIcon.vue'

defineProps<{ label: string; found: string }>()
const query = defineModel<string>({ required: true })
const emit = defineEmits<{ down: [event: KeyboardEvent] }>()
defineSlots<{ default?(): unknown }>()
const input = ref<HTMLInputElement | null>(null)

function focus(): void {
  input.value?.focus()
}

function clear(): void {
  query.value = ''
  focus()
}

defineExpose({ focus })
</script>

<template>
  <div class="tag-add-shell tag-add-shell--flush prks-bulk-search">
    <div class="tag-add-shell__field">
      <span class="tag-add-shell__icon" aria-hidden="true"><PrksIcon name="search" size="nav" /></span>
      <input
        ref="input"
        v-model="query"
        type="search"
        class="tag-add-shell__input"
        data-bulk-search
        maxlength="300"
        autocomplete="off"
        :aria-label="label"
        :placeholder="label"
        @keydown.down="emit('down', $event)"
      >
      <button v-if="query" type="button" class="tag-add-shell__clear" :aria-label="t('common.clearSearch')" data-bulk-reset @click="clear">&times;</button>
    </div>
  </div>
  <div class="prks-bulk-results"><span role="status" data-bulk-results>{{ found }}</span><slot /></div>
</template>
