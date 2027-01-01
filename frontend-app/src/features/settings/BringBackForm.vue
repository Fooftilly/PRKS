<script setup lang="ts">
/** Body of "Bring back from this backup": the entries of the verified upload, and the missing ones to add again. */
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useQueryClient } from '@tanstack/vue-query'
import { backupRefusal, bringBackEntries, outcomeUnknown, readBackupEntries, type BackupEntry } from '../../api/backups'
import { serverExplanation } from '../../api/http'
import { stepUpFailure, withStepUp } from '../../api/passkeys'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { useDialogLifecycle } from '../../modal/dialogs'
import { focusField } from '../create-forms/keyboard'
import { nameHasWords } from '../name-filter'
import { recordsBroughtBack } from '../pictures/pages'
import { byKindAndTitle, countKinds, countsText, entryKey, KIND_ICONS, kindName, neededBy, stateName } from './backup-entries'
import { formatBackupCreated } from './backup-format'
import { restoreSession } from './restore-session'

const PAGE = 100
const SHOW = ['missing', 'all'] as const

const queryClient = useQueryClient()
const entries = shallowRef<BackupEntry[]>([])
const byKey = computed(() => new Map(entries.value.map((entry) => [entryKey(entry), entry])))
/** Tags come back only with an entry that has them. */
const listed = computed(() => entries.value.filter((entry) => entry.kind !== 'tag'))
const missing = computed(() => listed.value.filter((entry) => entry.state === 'missing'))

const phase = ref<'reading' | 'ready' | 'failed'>('reading')
const query = ref('')
const show = ref<(typeof SHOW)[number]>('missing')
const limit = ref(PAGE)
const chosen = ref(new Set<string>())
const busy = ref(false)
const failure = shallowRef<LiveText>(NO_TEXT)
const done = shallowRef<LiveText>(NO_TEXT)
const list = useTemplateRef('list')
let reading = 0
/** Another value for each opening: an answer to an earlier one must not change this one. */
let opening = 0

const matches = computed(() => (show.value === 'missing' ? missing.value : listed.value)
  .filter((entry) => !query.value.trim() || nameHasWords(entry.title, query.value)))
const shown = computed(() => matches.value.slice(0, limit.value))
const selectable = computed(() => matches.value.filter((entry) => entry.state === 'missing'))
const unselected = computed(() => selectable.value.filter((entry) => !chosen.value.has(entryKey(entry))))
const chosenEntries = computed(() => missing.value.filter((entry) => chosen.value.has(entryKey(entry))))
const comesBack = computed(() => {
  if (!chosenEntries.value.length) return t('settings.bringBack.selectedNone')
  const selected = countsText(countKinds(chosenEntries.value))
  const others = countsText(countKinds(neededBy(chosenEntries.value, byKey.value)))
  return others ? t('settings.bringBack.selectedWith', { entries: selected, others }) : t('settings.bringBack.selected', { entries: selected })
})

watch([query, show], () => {
  limit.value = PAGE
  list.value?.scrollTo?.({ top: 0 })
})

async function read(): Promise<void> {
  const request = reading += 1
  const token = restoreSession.token
  if (!entries.value.length) phase.value = 'reading'
  try {
    const found = await readBackupEntries(token)
    if (reading !== request) return
    entries.value = byKindAndTitle(found)
    chosen.value = new Set([...chosen.value].filter((key) => byKey.value.get(key)?.state === 'missing'))
    phase.value = 'ready'
  } catch (error) {
    if (reading !== request) return
    entries.value = []
    phase.value = 'failed'
    explain(error, token, () => t('settings.bringBack.readFailed'))
  }
}

function explain(error: unknown, token: string, otherwise: LiveText): void {
  if (['unknown_token', 'staged_lost'].includes(backupRefusal(error))) {
    if (restoreSession.token === token) restoreSession.token = ''
    entries.value = []
    phase.value = 'failed'
    failure.value = () => t('settings.bringBack.lost')
    return
  }
  const refused = stepUpFailure(error)
  const text = serverExplanation(error)
  failure.value = () => refused || text || otherwise()
}

async function retry(): Promise<void> {
  failure.value = NO_TEXT
  await read()
}

function toggle(entry: BackupEntry): void {
  const key = entryKey(entry)
  const next = new Set(chosen.value)
  if (!next.delete(key)) next.add(key)
  chosen.value = next
}

function selectAll(): void {
  chosen.value = new Set([...chosen.value, ...selectable.value.map(entryKey)])
}

async function showMore(): Promise<void> {
  const next = shown.value.length
  limit.value += PAGE
  await nextTick()
  list.value?.querySelectorAll<HTMLInputElement>('li')[next]?.querySelector('input')?.focus()
}

function refreshPages(): void {
  recordsBroughtBack()
  window.prksOfflineMarkRecordsAdded?.()
  void queryClient.invalidateQueries()
  window.prksRefreshOpenPages?.()
}

async function submit(): Promise<void> {
  if (busy.value || !chosenEntries.value.length) return
  busy.value = true
  failure.value = done.value = NO_TEXT
  const token = restoreSession.token
  const own = opening
  const submitted = chosenEntries.value
  try {
    const added = await withStepUp(() => bringBackEntries(token, submitted))
    refreshPages()
    if (own !== opening) return
    chosen.value = new Set()
    done.value = () => t('settings.bringBack.done', { entries: countsText(added) })
  } catch (error) {
    const unknown = !stepUpFailure(error) && outcomeUnknown(error)
    if (unknown) refreshPages()
    if (own !== opening) return
    if (unknown) failure.value = () => t('settings.bringBack.unconfirmed')
    else explain(error, token, () => t('settings.bringBack.failed'))
  }
  if (restoreSession.token) await read()
  if (own !== opening) return
  busy.value = false
  await nextTick()
  if (document.activeElement === document.body) focusField('prks-bring-back-search')
}

useDialogLifecycle({
  opened: () => {
    opening += 1
    busy.value = false
    entries.value = []
    chosen.value = new Set()
    query.value = ''
    show.value = 'missing'
    limit.value = PAGE
    failure.value = done.value = NO_TEXT
    void read()
  },
  closed: () => {
    opening += 1
    reading += 1
    entries.value = []
  },
  focusInitial: () => focusField('prks-bring-back-search'),
})
</script>

<template>
  <div class="bring-back">
    <p class="prks-settings-hint">{{ t('settings.bringBack.intro') }}</p>
    <PrksNameFilter
      v-model="query" input-id="prks-bring-back-search" :maxlength="300"
      :label="t('settings.bringBack.search')" :placeholder="t('settings.bringBack.search')"
    />
    <p v-if="phase === 'reading'" class="prks-settings-hint" role="status">{{ t('settings.bringBack.reading') }}</p>
    <PrksButton v-else-if="phase === 'failed' && restoreSession.token" id="prks-bring-back-retry" @click="retry">{{ t('settings.bringBack.retry') }}</PrksButton>
    <template v-else-if="phase === 'ready'">
      <PrksChoiceGroup
        id="prks-bring-back-show" v-model="show" :label="t('settings.bringBack.show')" :choices="SHOW" :disabled="busy"
        :label-for="(choice) => choice === 'missing'
          ? t('settings.bringBack.showMissing', { count: missing.length }) : t('settings.bringBack.showAll', { count: listed.length })"
      />
      <ul v-if="shown.length" id="prks-bring-back-list" ref="list" role="list" class="bring-back__list" :aria-label="t('settings.bringBack.list')">
        <li v-for="entry in shown" :key="entryKey(entry)">
          <component
            :is="entry.state === 'missing' ? 'label' : 'div'" class="bring-back__entry"
            :class="{ 'bring-back__entry--missing': entry.state === 'missing' }" :data-entry-state="entry.state"
            :for="entry.state === 'missing' ? `prks-bring-back-${entryKey(entry)}` : undefined"
          >
            <input
              v-if="entry.state === 'missing'" :id="`prks-bring-back-${entryKey(entry)}`" type="checkbox" :checked="chosen.has(entryKey(entry))"
              :disabled="busy" @change="toggle(entry)"
            >
            <span v-else class="bring-back__no-box" />
            <PrksIcon :name="KIND_ICONS[entry.kind]" size="nav" />
            <span class="bring-back__text">
              <span class="bring-back__title">{{ entry.title }}</span>
              <span class="bring-back__meta">{{ t('settings.bringBack.changed', { kind: kindName(entry.kind), time: formatBackupCreated(entry.changed_at) }) }}</span>
              <span v-if="show === 'all'" class="bring-back__meta">{{ stateName(entry.state) }}</span>
            </span>
          </component>
        </li>
        <li v-if="matches.length > shown.length" class="bring-back__more">
          <PrksButton id="prks-bring-back-more" variant="ghost" @click="showMore">{{ t('settings.bringBack.more') }}</PrksButton>
        </li>
      </ul>
      <p v-else class="prks-settings-hint" role="status">{{ t(show === 'missing' && !missing.length ? 'settings.bringBack.noneMissing' : 'settings.bringBack.noMatch') }}</p>
      <div v-if="missing.length" class="bring-back__actions">
        <p id="prks-bring-back-selection" aria-live="polite">{{ comesBack }}</p>
        <PrksButton v-if="unselected.length > 1" id="prks-bring-back-all" variant="ghost" :disabled="busy" @click="selectAll">{{ t('settings.bringBack.selectAll', { count: selectable.length }) }}</PrksButton>
        <PrksButton v-if="chosenEntries.length" id="prks-bring-back-clear" variant="ghost" :disabled="busy" @click="chosen = new Set()">{{ t('settings.bringBack.clear') }}</PrksButton>
        <PrksButton
          id="prks-bring-back-submit" variant="primary" icon="rotate-ccw" :disabled="busy || !chosenEntries.length"
          :aria-busy="busy ? 'true' : undefined" aria-describedby="prks-bring-back-selection" @click="submit"
        >{{ t(busy ? 'settings.bringBack.busy' : 'settings.bringBack.submit') }}</PrksButton>
      </div>
    </template>
    <PrksInlineMessage v-if="failure()" id="prks-bring-back-failure" tone="error" status>{{ failure() }}</PrksInlineMessage>
    <PrksInlineMessage v-else-if="done()" id="prks-bring-back-done" status>{{ done() }}</PrksInlineMessage>
  </div>
</template>

<style scoped>
.bring-back { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-md); }
.bring-back__list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: min(26rem, 45dvh);
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.bring-back__list li + li { border-top: 1px solid var(--border); }
.bring-back__entry {
  display: flex;
  align-items: flex-start;
  gap: var(--space-sm);
  padding: var(--space-sm);
  min-height: 44px;
  margin: 0;
  font-weight: var(--weight-normal);
}
.bring-back__entry--missing { cursor: pointer; }
.bring-back__entry--missing:hover { background: var(--surface-muted); }
.bring-back__entry:has(:focus-visible) { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.bring-back__entry input { flex: none; width: 13px; min-height: 0; margin: 3px 0 0; accent-color: var(--accent); }
.bring-back__no-box { flex: none; width: 13px; }
.bring-back__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.bring-back__title { display: block; color: var(--text-primary); font-weight: var(--weight-semibold); }
.bring-back__meta { display: block; font-size: var(--text-sm); color: var(--text-secondary); }
.bring-back__more { padding: var(--space-xs); }
.bring-back__actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.bring-back__actions p { flex: 1 1 100%; margin: 0; overflow-wrap: anywhere; }
@media (max-width: 900px), (any-pointer: coarse) {
  .bring-back .prks-btn { min-height: 44px; }
}
</style>
