<script setup lang="ts">
import { t } from '../../i18n'
import { elsewhereNoteId } from './view'

defineProps<{
  field: string
  /** The id of the field this note describes. */
  forId: string
  /** The value saved in another place; nothing shows while it is undefined. */
  value: string | undefined
}>()
</script>

<template>
  <p
    v-if="value !== undefined"
    :id="elsewhereNoteId(forId, value)"
    class="prks-field__help prks-project-elsewhere"
    :data-prks-elsewhere="field"
  >
    {{ value ? t('projects.edit.savedElsewhere', { value }) : t('projects.edit.clearedElsewhere') }}
  </p>
</template>
