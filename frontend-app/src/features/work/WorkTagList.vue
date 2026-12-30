<script setup lang="ts">
/** The tags of a file in Details. Each chip has its own Remove; `Add tag` in the card opens the tag field. */
import { ref } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import type { WorkPanelTag } from './panel-read'
import { useRemovalFocus } from './removal-focus'

defineProps<{ tags: readonly WorkPanelTag[] }>()

const root = ref<HTMLElement | null>(null)
const removing = ref(new Set<string>())
const holdFocus = useRemovalFocus(root, '.work-tag-remove', '#panel-content [data-prks-action="work-tag-picker"]')

async function remove(tag: WorkPanelTag, button: Element): Promise<void> {
  holdFocus(button)
  removing.value.add(tag.id)
  try {
    await window.prksRemoveWorkTag?.(tag.id)
  } finally {
    removing.value.delete(tag.id)
  }
}
</script>

<template>
  <div ref="root" class="work-tag-list">
    <span v-if="tags.length === 0" class="work-tags-empty">{{ t('work.panel.noTags') }}</span>
    <span
      v-for="tag in tags"
      :key="tag.id || tag.name"
      class="tag work-tag-chip work-tag-chip--colored"
      :style="{ '--tag-accent': tag.color || '#6d6cf7' }"
    >
      <a class="work-tag-chip__link" :href="`#/search?tag=${encodeURIComponent(tag.name)}`">{{ tag.name }}</a>
      <button
        v-if="!readOnly && tag.id"
        type="button"
        class="work-tag-remove"
        :disabled="tag.waiting"
        :aria-busy="removing.has(tag.id) || undefined"
        :aria-label="t('work.panel.removeTag', { name: tag.name })"
        :title="tag.waiting ? t('sync.tagEditor.waitingRetry') : t('work.panel.removeTag', { name: tag.name })"
        @click="removing.has(tag.id) || remove(tag, $event.currentTarget as Element)"
      >
        <PrksIcon name="x" size="sm" />
      </button>
    </span>
  </div>
</template>

<style scoped>
.work-tag-list { display: contents; }
</style>
