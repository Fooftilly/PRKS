<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import { excerpt } from '../passages/model'
import HighlightChip from '../work/HighlightChip.vue'
import { meaningById } from '../work/highlight-meanings'
import { canInsert, citation, type Highlight, type HighlightWork } from './model'

const props = defineProps<{
  row: Highlight
  work: HighlightWork | undefined
  used: boolean
  /** The one card whose controls are in the Tab order. */
  current: boolean
  usedLabel: string
  failure: string
}>()
const emit = defineEmits<{ open: [event: MouseEvent]; insert: [withComment: boolean] }>()

const root = ref<HTMLElement | null>(null)
const meaning = computed(() => meaningById(props.row.meaning))
const source = computed(() => citation(props.row, props.work))
const text = computed(() => excerpt(props.row.text, 400))
const insertable = computed(() => canInsert(props.row))
const tabindex = computed(() => (props.current ? undefined : -1))
const state = computed(() => {
  if (props.row.text_state === 'unread') return t('highlights.panel.unread')
  if (props.row.text_state === 'failed') return t('highlights.panel.failed')
  if (!text.value) return t('highlights.panel.noText')
  return props.row.text_state === 'earlier' ? t('highlights.panel.earlier') : ''
})

/** Insert, or the sentence where nothing can be inserted. */
function focus(): void {
  const insert = root.value?.querySelector<HTMLElement>('[data-prks-role="highlight-insert"]')
  const target = insert && insert.offsetParent ? insert : root.value?.querySelector<HTMLElement>('[data-prks-role="highlight-open"]')
  target?.focus()
}
defineExpose({ focus })
</script>

<template>
  <li ref="root" class="highlight-card" :data-highlight-id="row.id" :data-used="used || undefined">
    <HighlightChip :color="row.color" :icon="meaning?.icon" />
    <div class="highlight-card__body">
      <button
        type="button"
        class="highlight-card__open"
        data-prks-role="highlight-open"
        :tabindex="tabindex"
        :aria-label="t('highlights.panel.openNamed', { text: text || source })"
        @click="emit('open', $event)"
        @auxclick="emit('open', $event)"
      >
        <span v-if="text" class="highlight-card__text">{{ text }}</span>
        <span v-if="state" class="highlight-card__state">{{ state }}</span>
      </button>
      <p v-if="row.comment" class="highlight-card__comment">{{ t('highlights.panel.comment', { text: excerpt(row.comment, 280) }) }}</p>
      <div class="highlight-card__foot">
        <p class="meta-row highlight-card__source">
          <span v-if="meaning" class="prks-sr-only">{{ meaning.name }}, </span>{{ source }}<template v-if="used"> · <strong>{{ usedLabel }}</strong></template>
        </p>
        <div v-if="insertable && !readOnly" class="highlight-card__actions" data-prks-edit>
          <PrksButton
            v-if="row.comment.trim()"
            variant="ghost"
            size="sm"
            data-prks-role="highlight-insert-comment"
            :tabindex="tabindex"
            @click="emit('insert', true)"
          >
            {{ t('highlights.panel.insertWithComment') }}
          </PrksButton>
          <PrksButton
            size="sm"
            data-prks-role="highlight-insert"
            :tabindex="tabindex"
            :aria-label="t('highlights.panel.insertNamed', { source })"
            @click="emit('insert', false)"
          >
            {{ t('highlights.panel.insert') }}
          </PrksButton>
        </div>
      </div>
      <PrksInlineMessage v-if="failure" tone="error" status>{{ failure }}</PrksInlineMessage>
    </div>
  </li>
</template>

<style scoped>
.highlight-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-sm);
  padding: var(--space-md);
  border-bottom: 1px solid var(--border);
}
.highlight-card__open {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.highlight-card__open:hover .highlight-card__text { text-decoration: underline; }
.highlight-card__text {
  display: block;
  font-family: var(--font-family-serif);
  font-size: var(--text-md);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.highlight-card__state {
  display: block;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
.highlight-card__comment {
  margin: var(--space-xs) 0 0;
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.highlight-card__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-xs) var(--space-sm);
  margin-top: var(--space-xs);
}
.highlight-card__source {
  flex: 1 1 9rem;
  margin: 0;
  overflow-wrap: anywhere;
}
.highlight-card__source strong { font-weight: var(--weight-semibold); }
.highlight-card__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-xs);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .highlight-card__actions button { min-height: 44px; }
}
</style>
