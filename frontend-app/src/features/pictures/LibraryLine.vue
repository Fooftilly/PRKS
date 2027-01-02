<script setup lang="ts">
/** Where the pages of a source come from, under which terms, and how many of them PRKS holds. */
import { computed } from 'vue'
import { atLibrary, type PicturePage, type PicturesFrom } from '../../api/pictures'
import { t } from '../../i18n'
import { rightsName } from './rights'

const props = defineProps<{ from: PicturesFrom; pages: readonly PicturePage[] }>()
const stored = computed(() => props.pages.filter((page) => !atLibrary(page)).length)
const terms = computed(() => rightsName(props.from.rights_url) || (props.from.rights_url ? t('pictures.library.terms') : ''))
</script>

<template>
  <p class="library-line" data-library-line>
    <span>{{ from.holder ? t('pictures.library.fromHolder', { holder: from.holder }) : t('pictures.library.from') }}</span>
    <a v-if="terms" :href="from.rights_url" target="_blank" rel="noopener noreferrer">{{ terms }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
    <span v-else-if="from.rights_note" class="library-line__note" :title="from.rights_note">{{ from.rights_note }}</span>
    <span>{{ stored ? t('pictures.library.stored', { stored, count: pages.length }) : t('pictures.library.notStored') }}</span>
    <span v-if="from.left_out" data-left-out>{{ t('pictures.library.leftOut', { count: from.left_out }) }}</span>
    <a v-if="from.homepage" :href="from.homepage" target="_blank" rel="noopener noreferrer">{{ t('pictures.library.open') }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
  </p>
</template>

<style scoped>
.library-line { display: flex; flex-wrap: wrap; gap: 0 var(--space-md); overflow-wrap: anywhere; }
.library-line__note { max-width: 24rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
