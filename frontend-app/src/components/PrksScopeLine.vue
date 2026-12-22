<script setup lang="ts">
import { computed } from 'vue'
import { scopeLineParts, type ScopeLineOptions } from './scopeLine'

const props = defineProps<ScopeLineOptions & { text?: string }>()
// The live region stays mounted: one created together with its text is not announced everywhere.

const parts = computed(() => {
  if (props.text != null && props.text !== '') return [props.text]
  return scopeLineParts(props)
})
</script>

<template>
  <p class="prks-scope-line" role="status"><template v-for="(part, index) in parts" :key="part"><span v-if="index > 0" class="prks-summary-sep" aria-hidden="true"> · </span>{{ part }}</template></p>
</template>
