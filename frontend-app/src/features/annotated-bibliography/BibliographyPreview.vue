<script setup lang="ts">
import type { Block, ExportDocument, Inline } from '../note-export/model'

defineProps<{ document: ExportDocument }>()

/** The parts of a line that this document can have. */
const partsOf = (block: Block): readonly Inline[] =>
  (block.kind === 'heading' || block.kind === 'paragraph' ? block.inlines : [])
const tagOf = (block: Block): string => (block.kind === 'heading' ? `h${Math.min(block.level + 3, 6)}` : 'p')
const nameOf = (block: Block): string => (block.kind === 'paragraph' ? block.role ?? '' : block.kind)
</script>

<template>
  <div class="bibliography-preview">
    <h4 v-if="document.title" class="bibliography-preview__title">{{ document.title }}</h4>
    <component :is="tagOf(block)" v-for="(block, at) in document.blocks" :key="at" :class="`is-${nameOf(block)}`">
      <template v-for="(part, place) in partsOf(block)" :key="place">
        <br v-if="part.kind === 'break'">
        <component
          :is="part.marks.sup ? 'sup' : part.marks.sub ? 'sub' : 'span'" v-else-if="part.kind === 'text'"
          :class="{ 'is-italic': part.marks.italic, 'is-bold': part.marks.bold }"
        >{{ part.text }}</component>
      </template>
    </component>
  </div>
</template>

<style scoped>
.bibliography-preview {
  max-width: 44rem;
  font-family: Georgia, 'Times New Roman', serif;
  font-size: var(--text-md);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.bibliography-preview__title { margin: 0 0 var(--space-md); font-family: inherit; font-size: var(--text-xl); }
.is-heading { margin: var(--space-lg) 0 var(--space-sm); font-family: inherit; font-size: var(--text-lg); }
.is-bibliography { margin: var(--space-md) 0 var(--space-xs); padding-inline-start: 2.25rem; text-indent: -2.25rem; }
.is-annotation { margin: 0 0 var(--space-xs); padding-inline-start: 2.25rem; }
.is-italic { font-style: italic; }
.is-bold { font-weight: var(--weight-bold); }
</style>
