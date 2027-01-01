<script setup lang="ts">
/** What PRKS stores of a source at a library (#2373), or why there is none. */
import { computed } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import { t } from '../../../i18n'
import { useNewFileState } from './state'

const emit = defineEmits<{ again: [] }>()
const state = useNewFileState()
const source = computed(() => (typeof state.library.value === 'object' ? state.library.value : null))
const PROBLEMS = { missing: 'addSource.library.missing', several: 'addSource.library.several', tooMany: 'addSource.library.tooMany', silent: 'addSource.library.silent' } as const
const problem = computed(() => {
  const found = state.library.value
  return typeof found === 'string' && found !== 'asking' ? found : null
})
</script>

<template>
  <div v-if="problem" class="new-file-library" data-library-problem>
    <PrksInlineMessage tone="warning">{{ t(PROBLEMS[problem]) }}</PrksInlineMessage>
    <PrksButton v-if="problem === 'silent'" size="sm" data-library-again :disabled="state.busy.value" @click="emit('again')">{{ t('addSource.item.again') }}</PrksButton>
  </div>
  <p v-else-if="source" class="prks-field__help" data-library-stored>{{ t('addSource.library.stored') }}<template v-if="source.may_keep">{{ ' ' + t('addSource.library.mayKeep') }}</template><template v-if="source.left_out">{{ ' ' + t('addSource.library.leftOut', { count: source.left_out }) }}</template></p>
</template>

<style scoped>
.new-file-library { display: grid; justify-items: start; gap: var(--space-sm); }
</style>
