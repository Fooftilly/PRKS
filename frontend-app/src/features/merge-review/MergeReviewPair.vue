<script setup lang="ts">
import { onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'

interface RecordInfo { title: string, detail: string }
defineProps<{ source: RecordInfo, target: RecordInfo, busy: boolean, searchId: string }>()
defineEmits<{ change: [] }>()

const heading = ref<HTMLElement | null>(null)
onMounted(() => {
  // Leave the keyboard behind when the search result becomes a review.
  const el = heading.value
  if (!el || el.closest('[inert], [hidden], .hidden')) return
  if (document.activeElement === document.body || el.closest('.prks-work-merge')?.contains(document.activeElement)) {
    el.focus({ preventScroll: true })
    el.closest('.modal-body')?.scrollTo?.(0, 0)
  }
})
</script>

<template>
  <div class="merge-review-bar">
    <h3 ref="heading" tabindex="-1">{{ t('common.mergeReview.title') }}</h3>
    <PrksButton size="sm" icon="search" :disabled="busy" :aria-controls="searchId" @click="$emit('change')">
      {{ t('common.mergeReview.change') }}
    </PrksButton>
  </div>
  <dl class="prks-work-merge__pair" v-bind="$attrs">
    <dt><PrksIcon name="check" size="sm" />{{ t('common.mergeReview.kept') }}</dt>
    <dd data-merge-side="target">
      <span class="prks-work-merge__label">{{ target.title }}</span>
      <span class="prks-work-merge__detail">{{ target.detail }}</span>
    </dd>
    <dt><PrksIcon name="minus" size="sm" />{{ t('common.mergeReview.removed') }}</dt>
    <dd data-merge-side="source">
      <span class="prks-work-merge__label">{{ source.title }}</span>
      <span class="prks-work-merge__detail">{{ source.detail }}</span>
    </dd>
  </dl>
</template>
