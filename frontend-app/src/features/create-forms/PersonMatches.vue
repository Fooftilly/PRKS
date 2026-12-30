<script setup lang="ts">
/** People with a name like the one typed in New Person, offered before another one is made. */
import { onBeforeUnmount, reactive, watch } from 'vue'
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { roleLabel } from '../../domain/labels'
import { personLabel, type PersonFields } from './person-options'

const props = defineProps<{
  people: readonly (PersonFields & { assigned_roles?: string[] })[]
  busy: boolean
}>()
const emit = defineEmits<{ use: [person: PersonFields] }>()

/** Files of each person, once known. The People list does not have the number. */
const files = reactive(new Map<string, number>())
const asked = new Set<string>()
let timer = 0

async function countFiles(id: string): Promise<void> {
  asked.add(id)
  try {
    const read = await window.prksOfflineReadEntity?.('person', id, `/api/persons/${encodeURIComponent(id)}`,
      { preferCacheWhenOffline: true })
    const works = (read?.value as { works?: { id?: unknown }[] } | null | undefined)?.works
    if (Array.isArray(works)) files.set(id, new Set(works.map((work) => String(work.id))).size)
  } catch {
    // The row is of use without the number.
  }
}

watch(() => props.people.map((person) => String(person.id)).join(' '), () => {
  clearTimeout(timer)
  timer = window.setTimeout(() => {
    for (const person of props.people) if (!asked.has(String(person.id))) void countFiles(String(person.id))
  }, 300)
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))

function initials(person: PersonFields): string {
  return [person.first_name, person.last_name]
    .map((name) => [...(name || '').trim()][0] ?? '').join('').toLocaleUpperCase()
}

function details(person: PersonFields & { assigned_roles?: string[] }): string {
  const count = files.get(String(person.id))
  return [
    ...(person.assigned_roles ?? []).map(roleLabel),
    ...(count === undefined ? [] : [t('createForms.person.fileCount', { count })]),
  ].join(' · ')
}
</script>

<template>
  <ul v-if="people.length" class="person-matches" :aria-label="t('createForms.person.matches')">
    <li v-for="person in people" :key="person.id" class="person-matches__row">
      <PrksIcon class="person-matches__icon" name="users" size="nav" />
      <span class="person-matches__initials" aria-hidden="true" translate="no">{{ initials(person) }}</span>
      <span class="person-matches__text">
        <I18nText keypath="createForms.person.didYouMean">
          <template #name><strong translate="no">{{ personLabel(person) }}</strong></template>
        </I18nText>
        <span v-if="details(person)" class="person-matches__details">{{ ' ' + details(person) }}</span>
      </span>
      <PrksButton
        class="person-matches__use"
        :disabled="busy"
        :aria-label="t('createForms.person.useExistingLabel', { name: personLabel(person) })"
        @click="emit('use', person)"
      >{{ t('createForms.person.useExisting') }}</PrksButton>
    </li>
  </ul>
</template>

<style scoped>
.person-matches {
  display: grid;
  margin: 0;
  padding: 0;
  border: 1px solid var(--warning);
  background: var(--warning-soft);
  color: var(--text-primary);
  font-size: var(--text-md);
  list-style: none;
}
.person-matches__row {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-xs) var(--space-sm);
}
.person-matches__row + .person-matches__row { border-top: 1px solid var(--border); }
.person-matches__icon { display: inline-flex; flex: none; color: var(--text-warning); }
.person-matches__initials {
  display: grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  font-size: var(--text-xs);
  font-weight: 600;
}
.person-matches__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.person-matches__details { color: var(--text-secondary); font-size: var(--text-sm); }
.person-matches__use { flex: none; }
@media (max-width: 480px) {
  .person-matches__icon { display: none; }
}
</style>
