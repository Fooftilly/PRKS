<script setup lang="ts">
/** What stands in place of a further file that cannot be shown. */
import PrksButton from '../../components/PrksButton.vue'
import { t } from '../../i18n'

defineProps<{ message: string; retry?: boolean }>()
const emit = defineEmits<{ again: [] }>()
</script>

<template>
  <div class="file-problem" role="alert">
    <p>{{ message }}</p>
    <PrksButton v-if="retry" size="sm" @click="emit('again')">{{ t('common.action.retry') }}</PrksButton>
  </div>
</template>

<style scoped>
.file-problem { display: grid; flex: 1; align-content: center; justify-items: center; gap: var(--space-sm); padding: var(--space-md); text-align: center; }
.file-problem p { max-width: 32rem; margin: 0; }
</style>
