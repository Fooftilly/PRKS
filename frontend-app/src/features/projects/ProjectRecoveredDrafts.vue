<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import type { RecoveredDraft } from './drafts'
import { projectEditingKey } from './editing'
import type { ProjectIntents } from './intents'

const props = defineProps<{ intents: ProjectIntents }>()

const editing = inject(projectEditingKey)
const drafts = computed(() => editing?.recoveredDrafts() ?? [])
const copied = ref<{ key: string; ok: boolean } | null>(null)

function heading(draft: RecoveredDraft): string {
  if (draft.record.kind === 'link') return t('projects.stranded.linkTitle', { record: draft.title })
  if (draft.record.kind === 'project') return t('projects.stranded.projectTitle', { project: draft.title })
  return draft.title
}

function note(draft: RecoveredDraft): string {
  if (draft.tailMissing) return t('projects.recovered.tailMissing')
  if (draft.reviewOnly) return t('projects.recovered.earlierLibrary')
  return editing?.canResume(draft) ? t('projects.recovered.note') : t('projects.recovered.noEditor')
}

async function copy(draft: RecoveredDraft): Promise<void> {
  const text = draft.fields.map((field) => `${field.label}:\n${field.value}`).join('\n\n')
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    copied.value = { key: draft.draftId, ok: true }
  } catch {
    copied.value = { key: draft.draftId, ok: false }
  }
}

async function discard(draft: RecoveredDraft): Promise<void> {
  const confirmed = await props.intents.confirm(
    t('projects.stranded.discardConfirm.title'),
    t('projects.stranded.discardConfirm.message'),
    t('projects.stranded.discard'),
  )
  if (confirmed) await editing?.discardRecovered(draft)
}
</script>

<template>
  <section
    v-if="drafts.length"
    class="research-entity__section"
    aria-labelledby="prks-project-recovered-h"
    data-prks-project-recovered
  >
    <PrksResearchSectionHead
      :title="t('projects.recovered.title')"
      heading-id="prks-project-recovered-h"
      :count="drafts.length"
    />
    <ul class="prks-project-links">
      <li v-for="draft in drafts" :key="draft.draftId" class="prks-project-link" data-prks-recovered-draft>
        <p class="prks-project-link__title">{{ heading(draft) }}</p>
        <PrksInlineMessage tone="warning">
          {{ note(draft) }}
        </PrksInlineMessage>
        <dl class="prks-project-overview">
          <template v-for="field in draft.fields" :key="field.label">
            <dt>{{ field.label }}</dt>
            <dd class="prks-project-text">{{ field.value }}</dd>
          </template>
        </dl>
        <div class="prks-project-form__actions">
          <PrksButton
            v-if="editing?.canResume(draft)"
            variant="primary"
            size="sm"
            data-prks-role="project-recovered-resume"
            @click="editing?.resumeDraft(draft)"
          >
            {{ t('projects.recovered.resume') }}
          </PrksButton>
          <PrksButton
            v-if="draft.fields.length"
            variant="secondary"
            size="sm"
            data-prks-role="project-recovered-copy"
            @click="copy(draft)"
          >
            {{ t('projects.stranded.copy') }}
          </PrksButton>
          <PrksButton variant="quiet-danger" size="sm" data-prks-role="project-recovered-discard" @click="discard(draft)">
            {{ t('projects.stranded.discard') }}
          </PrksButton>
          <span v-if="copied?.key === draft.draftId" class="meta-row" role="status">
            {{ copied.ok ? t('common.status.copied') : t('common.status.copyFailed') }}
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>
