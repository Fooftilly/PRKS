<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'
import type { NoteTemplateChoice } from './templates'

defineProps<{ choices: readonly NoteTemplateChoice[] }>()
const emit = defineEmits<{ pick: [choice: NoteTemplateChoice] }>()
</script>

<template>
  <ul class="note-template-choices">
    <li v-for="choice in choices" :key="choice.id">
      <button type="button" class="note-template-choice" @click="emit('pick', choice)">
        <PrksIcon :name="choice.icon" size="nav" />
        <span class="note-template-choice__name">{{ choice.name }}</span>
        <span v-if="choice.description" class="note-template-choice__description">{{ choice.description }}</span>
      </button>
    </li>
  </ul>
</template>

<style scoped>
.note-template-choices {
  display: grid;
  gap: var(--space-xs);
  margin: 0;
  padding: 0;
  list-style: none;
}
.note-template-choice {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: var(--space-sm);
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: var(--space-xs) var(--space-sm);
  border: 1px solid var(--border);
  border-radius: 0;
  background: var(--surface);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--text-sm);
  text-align: start;
  cursor: pointer;
}
.note-template-choice > :first-child { grid-row: span 2; color: var(--text-secondary); }
.note-template-choice:hover { background: var(--hover-overlay); }
.note-template-choice:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.note-template-choice__name { font-weight: var(--weight-semibold); overflow-wrap: anywhere; }
.note-template-choice__name:last-child { grid-row: span 2; }
.note-template-choice__description { grid-column: 2; color: var(--text-secondary); }
</style>
