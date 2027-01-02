<script setup lang="ts">
import type { MoreFile } from '../../api/more-files'
import { t } from '../../i18n'
import { renderNoteMarkdown } from '../../note-markdown/render'
import FileProblem from './FileProblem.vue'
import { MOST_BYTES } from './kinds'
import { useFileContent } from './read'
import { decodeText } from './table'

const props = defineProps<{ file: MoreFile }>()
const { content, failure, tooLarge, read } = useFileContent(props.file, MOST_BYTES.markdown!, (bytes) => renderNoteMarkdown(decodeText(bytes).text))
</script>

<template>
  <FileProblem v-if="failure" :message="failure()" :retry="!tooLarge" @again="read" />
  <p v-else-if="content === null" class="meta-row file-markdown__wait" role="status">{{ t('moreFiles.opening') }}</p>
  <!-- eslint-disable-next-line vue/no-v-html -- renderNoteMarkdown sanitizes it as it does a note. -->
  <div v-else class="file-markdown research-md" tabindex="0" role="region" :aria-label="file.name" v-html="content"></div>
</template>

<style scoped>
.file-markdown { flex: 1 1 0; min-height: 0; overflow-y: auto; padding: var(--space-lg); background: var(--surface); }
.file-markdown__wait { margin: 0; padding: var(--space-md); }
</style>
