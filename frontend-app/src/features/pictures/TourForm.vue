<script setup lang="ts">
/** The form of a tour, which has a title, or of one step, with a title, a note and a view. */
import PrksButton from '../../components/PrksButton.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import type { Tours, TourView } from './tours'

const props = defineProps<{
  tours: Tours
  /** The number of the page of the view, or 0 when it was deleted. */
  page?: number
  view?: () => TourView | null
}>()
const emit = defineEmits<{ submit: []; cancel: [] }>()
const { busy, problem, edit, lost } = props.tours
const problemId = newDomId()

function takeView(): void {
  const view = props.view?.()
  if (view) edit.view = view
}
</script>

<template>
  <form class="tour-form" data-tour-form @submit.prevent="emit('submit')" @keydown.esc.stop.prevent="emit('cancel')">
    <label class="tour-form__field">
      <span>{{ edit.kind === 'tour' ? t('pictures.tour.name') : t('pictures.tour.stepTitle') }}</span>
      <input v-model="edit.title" class="prks-input" maxlength="200" dir="auto" data-tour-title :required="edit.kind === 'tour'" :readonly="busy || lost" :aria-describedby="problem || lost ? problemId : undefined">
    </label>
    <template v-if="edit.kind === 'step'">
      <label class="tour-form__field">
        <span>{{ t('pictures.tour.note') }}</span>
        <textarea v-model="edit.note" class="prks-textarea" rows="3" maxlength="2000" dir="auto" data-tour-note :readonly="busy || lost" :aria-describedby="problem || lost ? problemId : undefined"></textarea>
      </label>
      <p class="tour-form__view" role="status">
        {{ !page ? t('pictures.tour.noPage') : edit.view === edit.wasView ? t('pictures.tour.shows', { page }) : t('pictures.tour.showsNow', { page }) }}
        <PrksButton size="sm" variant="ghost" :disabled="busy" data-tour-view @click="takeView">{{ t('pictures.tour.takeView') }}</PrksButton>
      </p>
    </template>
    <p v-if="problem || lost" :id="problemId" class="prks-status prks-status--danger tour-form__problem" role="alert">{{ lost ? t('pictures.tour.gone') : problem!() }}</p>
    <div class="tour-form__actions">
      <PrksButton v-if="!lost" size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
      <PrksButton size="sm" variant="ghost" :disabled="busy" @click="emit('cancel')">{{ t('common.action.cancel') }}</PrksButton>
    </div>
  </form>
</template>

<style scoped>
.tour-form { display: grid; flex: 1 1 100%; justify-self: stretch; gap: var(--space-sm); min-width: 0; padding: var(--space-sm) 0; }
.tour-form__field { display: grid; gap: var(--space-xs); font-size: var(--text-sm); }
.tour-form__field > input, .tour-form__field > textarea { width: 100%; box-sizing: border-box; }
.tour-form__field > textarea { resize: vertical; }
.tour-form__view, .tour-form__actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); margin: 0; font-size: var(--text-sm); }
.tour-form__view { color: var(--text-secondary); }
.tour-form__problem { margin: 0; }
</style>
