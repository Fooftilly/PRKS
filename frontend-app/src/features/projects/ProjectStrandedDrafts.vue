<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import { projectEditingKey, type StrandedDraft } from './editing'
import type { ProjectIntents } from './intents'

const props = defineProps<{ intents: ProjectIntents }>()

const editing = inject(projectEditingKey)
const drafts = computed(() => editing?.strandedDrafts() ?? [])
const copied = ref<{ key: string; ok: boolean } | null>(null)

function heading(draft: StrandedDraft): string {
  if (draft.kind === 'link') return t('projects.stranded.linkTitle', { record: draft.title })
  if (draft.kind === 'project') return t('projects.stranded.projectTitle', { project: draft.title })
  return draft.title
}

function gone(draft: StrandedDraft): string {
  if (draft.kind === 'link') return t('projects.stranded.linkGone')
  if (draft.kind === 'project') return t('projects.stranded.projectGone')
  return t('projects.stranded.questionGone')
}

async function copy(draft: StrandedDraft): Promise<void> {
  const text = draft.fields.map((field) => `${field.label}:\n${field.value}`).join('\n\n')
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    copied.value = { key: draft.key, ok: true }
  } catch {
    copied.value = { key: draft.key, ok: false }
  }
}

async function discard(draft: StrandedDraft): Promise<void> {
  const confirmed = await props.intents.confirm(
    t('projects.stranded.discardConfirm.title'),
    t('projects.stranded.discardConfirm.message'),
    t('projects.stranded.discard'),
  )
  if (confirmed) editing?.discardStranded(draft.key)
}
</script>

<template>
  <section
    v-if="drafts.length"
    class="research-entity__section"
    aria-labelledby="prks-project-stranded-h"
    data-prks-project-stranded
  >
    <PrksResearchSectionHead
      :title="t('projects.stranded.title')"
      heading-id="prks-project-stranded-h"
      :count="drafts.length"
    />
    <ul class="prks-project-links">
      <li v-for="draft in drafts" :key="draft.key" class="prks-project-link" :data-prks-stranded-draft="draft.key">
        <p class="prks-project-link__title">{{ heading(draft) }}</p>
        <PrksInlineMessage tone="warning">
          {{ gone(draft) }}
        </PrksInlineMessage>
        <dl class="prks-project-overview">
          <template v-for="field in draft.fields" :key="field.label">
            <dt>{{ field.label }}</dt>
            <dd class="prks-project-text">{{ field.value }}</dd>
          </template>
        </dl>
        <div class="prks-project-form__actions">
          <PrksButton
            v-if="draft.fields.length"
            variant="secondary"
            size="sm"
            data-prks-role="project-stranded-copy"
            @click="copy(draft)"
          >
            {{ t('projects.stranded.copy') }}
          </PrksButton>
          <PrksButton variant="quiet-danger" size="sm" data-prks-role="project-stranded-discard" @click="discard(draft)">
            {{ t('projects.stranded.discard') }}
          </PrksButton>
          <span v-if="copied?.key === draft.key" class="meta-row" role="status">
            {{ copied.ok ? t('common.status.copied') : t('common.status.copyFailed') }}
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>
