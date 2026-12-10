<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { t } from '../../i18n'
import type { ProjectIntents } from './intents'
import { discardOperation, projectActionMessage, projectOperations, projectWrite, type ProjectOperation } from './records'
import { refusedChange, refusedProjectChanges, type RefusedProjectChange } from './refused'

/**
 * The changes to one Project that PRKS refused. Each keeps what the
 * researcher typed until they apply it to the current copy or discard it.
 */
const props = defineProps<{
  projectId: string
  intents: ProjectIntents
}>()

const operations = projectOperations()
const changes = computed<RefusedProjectChange[]>(() =>
  refusedProjectChanges(operations.value, props.projectId).map(refusedChange),
)
const busy = ref<string | null>(null)
const failed = ref<{ id: string; message: string } | null>(null)
const copied = ref<{ id: string; ok: boolean } | null>(null)

async function resolve(op: ProjectOperation, apply: boolean): Promise<void> {
  if (busy.value) return
  busy.value = op.op_id
  failed.value = null
  try {
    await projectWrite((store) => {
      if (!apply) discardOperation(op)
      return store.resolveConflict(op.op_id, apply)
    })
  } catch (err) {
    failed.value = { id: op.op_id, message: projectActionMessage(err, t('projects.error.save')) }
  } finally {
    busy.value = null
  }
}

async function discard(change: RefusedProjectChange): Promise<void> {
  if (change.fields.length) {
    const confirmed = await props.intents.confirm(
      t('projects.stranded.discardConfirm.title'),
      t('projects.stranded.discardConfirm.message'),
      t('projects.stranded.discard'),
    )
    if (!confirmed) return
  }
  await resolve(change.op, false)
}

async function copy(change: RefusedProjectChange): Promise<void> {
  const text = change.fields.map((field) => `${field.label}:\n${field.value}`).join('\n\n')
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    copied.value = { id: change.op.op_id, ok: true }
  } catch {
    copied.value = { id: change.op.op_id, ok: false }
  }
}
</script>

<template>
  <section
    v-if="changes.length"
    class="research-entity__section"
    aria-labelledby="prks-project-refused-h"
    data-prks-project-refused
  >
    <PrksResearchSectionHead :title="t('projects.refused.title')" heading-id="prks-project-refused-h" :count="changes.length" />
    <ul class="prks-project-links">
      <li
        v-for="change in changes"
        :key="change.op.op_id"
        class="prks-project-link"
        :data-prks-refused-change="change.op.operation"
      >
        <p class="prks-project-link__title">{{ change.what }}</p>
        <PrksInlineMessage tone="error">{{ change.why || t('projects.refused.unexplained') }}</PrksInlineMessage>
        <dl v-if="change.fields.length" class="prks-project-overview">
          <template v-for="field in change.fields" :key="field.label">
            <dt>{{ field.label }}</dt>
            <dd class="prks-project-text">{{ field.value }}</dd>
          </template>
        </dl>
        <div class="prks-project-form__actions">
          <PrksButton
            v-if="change.reappliable"
            variant="primary"
            size="sm"
            :disabled="busy !== null"
            data-prks-role="project-refused-apply"
            @click="resolve(change.op, true)"
          >
            {{ t('projects.refused.apply') }}
          </PrksButton>
          <PrksButton
            v-if="change.fields.length"
            variant="secondary"
            size="sm"
            data-prks-role="project-refused-copy"
            @click="copy(change)"
          >
            {{ t('projects.stranded.copy') }}
          </PrksButton>
          <PrksButton
            variant="quiet-danger"
            size="sm"
            :disabled="busy !== null"
            data-prks-role="project-refused-discard"
            @click="discard(change)"
          >
            {{ t('projects.stranded.discard') }}
          </PrksButton>
          <span v-if="copied?.id === change.op.op_id" class="meta-row" role="status">
            {{ copied.ok ? t('common.status.copied') : t('common.status.copyFailed') }}
          </span>
        </div>
        <PrksInlineMessage v-if="failed?.id === change.op.op_id" tone="error" status>{{ failed.message }}</PrksInlineMessage>
      </li>
    </ul>
  </section>
</template>
