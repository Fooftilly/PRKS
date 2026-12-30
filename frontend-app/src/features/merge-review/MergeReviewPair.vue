<script setup lang="ts">
import { onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import MergePicture from './MergePicture.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'

interface RecordInfo {
  title: string
  detail: string
  /** A second line: what is in the record. */
  contents?: string
  picture?: string
  /** The record on the page behind the dialog. */
  here?: boolean
  /** Shown on demand. */
  id?: string
}
defineProps<{ source: RecordInfo, target: RecordInfo, busy: boolean, searchId: string, swappable?: boolean }>()
defineEmits<{ change: [], swap: [] }>()

const SIDES = ['target', 'source'] as const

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
    <div class="merge-review-bar__actions">
      <PrksButton v-if="swappable" size="sm" icon="arrow-left-right" :disabled="busy" data-merge-swap @click="$emit('swap')">
        {{ t('common.mergeReview.swap') }}
      </PrksButton>
      <PrksButton size="sm" icon="search" :disabled="busy" :aria-controls="searchId" @click="$emit('change')">
        {{ t('common.mergeReview.change') }}
      </PrksButton>
    </div>
  </div>
  <dl class="prks-work-merge__pair" v-bind="$attrs">
    <template v-for="side in SIDES" :key="side">
      <dt>
        <template v-if="side === 'target'"><PrksIcon name="check" size="sm" />{{ t('common.mergeReview.kept') }}</template>
        <template v-else><PrksIcon name="minus" size="sm" />{{ t('common.mergeReview.removed') }}</template>
        <span v-if="$props[side].here" class="prks-badge prks-badge--neutral" data-merge-here>{{ t('common.mergeReview.here') }}</span>
      </dt>
      <dd :data-merge-side="side" :class="{ 'has-picture': $props[side].picture }">
        <MergePicture v-if="$props[side].picture" :key="$props[side].picture" :src="$props[side].picture" />
        <span class="prks-work-merge__label">{{ $props[side].title }}</span>
        <span class="prks-work-merge__detail">{{ $props[side].detail }}</span>
        <span v-if="$props[side].contents" class="prks-work-merge__detail" data-merge-contents>{{ $props[side].contents }}</span>
        <details v-if="$props[side].id" class="prks-work-merge__id">
          <summary>{{ t('common.mergeReview.details') }}</summary>
          <span translate="no">{{ t('common.mergeReview.id', { id: $props[side].id }) }}</span>
        </details>
      </dd>
    </template>
  </dl>
</template>
