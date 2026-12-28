<script setup lang="ts">
/** The document type of a file: its name, after a small square in the colour of the type. */
import { computed } from 'vue'
import { t } from '../i18n'

const props = defineProps<{ type: string | null | undefined }>()
const type = computed(() => window.prksDocTypeMeta?.(props.type) ?? { value: props.type ?? '', label: props.type ?? '' })
</script>

<template>
  <span
    class="prks-doc-type"
    :style="{ '--doc-type-color': type.color, '--doc-type-border': type.border }"
    :title="t('types.bibtexType', { type: type.value })"
  >{{ type.label }}</span>
</template>
