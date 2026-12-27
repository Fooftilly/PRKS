<script setup lang="ts">
import { t } from '../i18n'
import PrksButton from './PrksButton.vue'
import PrksLinkButton from './PrksLinkButton.vue'
import PrksPictureState from './PrksPictureState.vue'

/** A library without a file. */
function newFile(event: MouseEvent): void {
  // A pointer click does not focus buttons in WebKit.
  const opener = event.currentTarget
  window.openModal?.('work-modal', opener instanceof HTMLElement ? { returnFocus: opener } : undefined)
}
</script>

<template>
  <PrksPictureState
    picture="first-book"
    :heading="t('components.emptyLibrary.heading')"
    :message="t('components.emptyLibrary.message')"
    data-prks-empty-library
  >
    <PrksButton variant="primary" @click="newFile">{{ t('folders.recent.newFile') }}</PrksButton>
    <PrksLinkButton href="#/processing-files">{{ t('components.emptyLibrary.import', { bib: '.bib', ris: '.ris' }) }}</PrksLinkButton>
  </PrksPictureState>
</template>
