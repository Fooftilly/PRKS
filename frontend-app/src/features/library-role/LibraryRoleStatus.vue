<script setup lang="ts">
import PrksButton from '../../components/PrksButton.vue'
import { t } from '../../i18n'
import { HELD_CHANGES_DIALOG_ID, hasHeldChanges, heldChanges, readOnly } from './role'

function openHeld(event: MouseEvent): void {
  window.openModal?.(HELD_CHANGES_DIALOG_ID, { returnFocus: event.currentTarget as HTMLElement })
}
</script>

<template>
  <PrksButton v-if="hasHeldChanges" size="sm" data-prks-role="held-changes-open" @click="openHeld">
    {{ t('libraryRole.held.open', { count: heldChanges.length }) }}
  </PrksButton>
  <p class="prks-library-role" role="status" data-prks-role="library-role">
    <template v-if="readOnly">
      <strong>{{ t('libraryRole.reader') }}</strong>
      <span class="prks-library-role__detail">{{ t('libraryRole.readerDetail') }}</span>
    </template>
  </p>
</template>
