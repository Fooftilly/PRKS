<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { TAGS_LINK } from '../../app-shell/catalog'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import I18nText from '../../i18n/I18nText'
import { formatters, NO_TEXT, t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { readOnly } from '../library-role/role'
import { registerTagsAliasCloser, registerTagsMergeCloser } from './closers'
import type { TagsIntents } from './intents'
import { watchTagAnswers } from './answers'
import type { AcknowledgedField } from './projection'
import type { TagsRefreshSink } from './session'
import TagColorPicker from './TagColorPicker.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksField from '../../components/PrksField.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksState from '../../components/PrksState.vue'
import DirectoryAliasScope from '../DirectoryAliasScope.vue'
import DirectoryAliasNames from '../DirectoryAliasNames.vue'
import { directoryMatches } from '../name-filter'
import type { TagCloudRow, TagsProjection } from './projection'

const props = defineProps<{
  projection: TagsProjection
  intents: TagsIntents
  refreshSink?: TagsRefreshSink
}>()

const aliasesOnly = ref(false)
const filter = ref('')

const { actionBusy, actionBlocked, withBusy } = usePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const adding = ref(false)
const addButton = ref<InstanceType<typeof PrksButton> | null>(null)
const newNameInput = ref<HTMLInputElement | null>(null)
const newName = ref('')
const createError = shallowRef<LiveText>(NO_TEXT)
const aliasTagId = ref<string | null>(null)
const nameDraft = ref('')
/** The name that the draft started from. */
const nameBase = shallowRef<AcknowledgedField | null>(null)
const changeError = shallowRef<LiveText>(NO_TEXT)
const colorError = shallowRef<LiveText>(NO_TEXT)
const takenBy = ref<string | null>(null)
const aliasDraft = ref('')
const aliasTrigger = ref<HTMLElement | null>(null)
const aliasAddError = shallowRef<LiveText>(NO_TEXT)
const aliasRemoveError = shallowRef<LiveText>(NO_TEXT)
const aliasDeleteError = shallowRef<LiveText>(NO_TEXT)
const refreshError = ref('')
const mergeSourceId = ref<string | null>(null)
const mergeTargetId = ref<string | null>(null)
const mergeFilter = ref('')
const mergeError = shallowRef<LiveText>(NO_TEXT)
const mergeTrigger = ref<HTMLElement | null>(null)
const rows = computed(() => props.projection.rows)
const aliasTag = computed(() => rows.value.find((row) => row.id === aliasTagId.value) ?? null)
const mergeSource = computed(() => rows.value.find((row) => row.id === mergeSourceId.value) ?? null)
const mergeTarget = computed(() => rows.value.find((row) => row.id === mergeTargetId.value) ?? null)
const aliased = computed(() => rows.value.filter(row => row.aliases.length > 0))
const results = computed(() => directoryMatches(aliasesOnly.value ? aliased.value : rows.value, filter.value))
// Preserve the directory's ordering for ties. Keep one copy of each tag
// so focus restoration after alias and merge dialogs stays unambiguous.
const groups = computed(() => {
  const { matches, needle } = results.value
  if (aliasesOnly.value || needle) return [{ label: '', items: matches }]
  const used = matches.filter(({ row }) => row.total > 0)
  const frequent = used.length < 6 ? [] : used
    .filter(({ row }) => row.total > 1)
    .sort((a, b) => b.row.total - a.row.total)
    .slice(0, 3)
  return [
    { label: t('tags.frequent'), items: frequent },
    { label: frequent.length ? t('tags.remaining') : '', items: used.filter((item) => !frequent.includes(item)) },
    { label: t('tags.unused'), items: matches.filter(({ row }) => !row.total) },
  ].filter(({ items }) => items.length)
})
const mergeResults = computed(() =>
  directoryMatches(rows.value, mergeFilter.value, mergeSourceId.value ?? undefined),
)

function openMatch(): void {
  const { target } = results.value
  if (target) props.intents.openTag(target.name)
}

function usage(row: TagCloudRow): string {
  const files = t('tags.files', { count: row.workCount })
  const folders = t('tags.folders', { count: row.folderCount })
  if (!row.folderCount) return files
  return row.workCount ? t('tags.usage', { files, folders }) : folders
}

let unregisterAlias: (() => void) | null = null
let unregisterMerge: (() => void) | null = null
let stopAnswers: (() => void) | null = null

function showRefreshFailure(message: string): void {
  refreshError.value = message
}

function aliasEditButton(tagId: string): HTMLElement | null {
  const root = rootEl.value
  if (!root) return null
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(tagId) : tagId
  const node = root.querySelector(`[data-tag-alias-edit="${escaped}"]`)
  return node instanceof HTMLElement ? node : null
}

function mergeRowButton(tagId: string): HTMLElement | null {
  const root = rootEl.value
  if (!root) return null
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(tagId) : tagId
  const node = root.querySelector(`[data-tag-merge="${escaped}"]`)
  return node instanceof HTMLElement ? node : null
}

function restoreFocus(trigger: HTMLElement | null, fallback: HTMLElement | null): void {
  const root = rootEl.value
  const target = trigger && trigger.isConnected && root?.contains(trigger)
    ? trigger
    : fallback ?? root?.querySelector<HTMLInputElement>('#tags-page-filter')
  if (!target || typeof target.focus !== 'function') return
  try {
    target.focus()
  } catch {
    /* The control may already be gone. */
  }
}

function closeAlias(): void {
  if (!aliasTagId.value) return
  const trigger = aliasTrigger.value
  const tagId = aliasTagId.value
  aliasTagId.value = null
  aliasDraft.value = ''
  aliasTrigger.value = null
  void nextTick(() => restoreFocus(trigger, tagId ? aliasEditButton(tagId) : null))
}

function closeMerge(): void {
  if (!mergeSourceId.value) return
  const trigger = mergeTrigger.value
  const sourceId = mergeSourceId.value
  mergeSourceId.value = null
  mergeTargetId.value = null
  mergeFilter.value = ''
  mergeError.value = NO_TEXT
  mergeTrigger.value = null
  void nextTick(() => restoreFocus(trigger, sourceId ? mergeRowButton(sourceId) : null))
}

function closeAliasFor(modal?: Element | null): boolean {
  if (modal instanceof Element) {
    const root = rootEl.value
    if (!root || !root.contains(modal)) return false
  }
  closeAlias()
  return true
}

function closeMergeFor(modal?: Element | null): boolean {
  if (modal instanceof Element) {
    const root = rootEl.value
    if (!root || !root.contains(modal)) return false
  }
  closeMerge()
  return true
}

function chipStyle(row: TagCloudRow): Record<string, string> {
  return {
    '--tag-accent': row.color,
    '--tag-border-width': row.borderWidth,
  }
}

function openAlias(row: TagCloudRow, event: MouseEvent): void {
  aliasTrigger.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  aliasDraft.value = ''
  nameDraft.value = row.name
  nameBase.value = row.base.name
  aliasTagId.value = row.id
}

function openMerge(row: TagCloudRow, event: MouseEvent): void {
  mergeTrigger.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  mergeTargetId.value = null
  mergeFilter.value = ''
  mergeSourceId.value = row.id
}

function onTagKeydown(row: TagCloudRow, event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  props.intents.openTag(row.name)
}

function toggleAdding(): void {
  adding.value = !adding.value
  if (adding.value) void nextTick(() => newNameInput.value?.focus())
}

function startAdding(): void {
  adding.value = true
  void nextTick(() => newNameInput.value?.focus())
}

function closeAdding(event: KeyboardEvent): void {
  if (event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  adding.value = false
  addButton.value?.focus()
}

/** The other tag that has `name` as its name or as one of its other names. */
function holderOf(name: string, except?: string): TagCloudRow | undefined {
  return rows.value.find(row => row.id !== except && row.spelled(name))
}

/** Enter is equivalent to the button of the field, except during IME composition. */
function onNameEnter(event: KeyboardEvent, action: 'create' | 'rename', run: () => void): void {
  if (event.isComposing) return
  event.preventDefault()
  if (!event.repeat && !actionBlocked(action)) run()
}

function createTag(): void {
  const name = newName.value.trim()
  if (!name) return
  const holder = holderOf(name)
  if (holder) {
    createError.value = () => t('tags.nameTaken', { name: holder.name })
    return
  }
  const previousFilter = filter.value
  const previousAliases = aliasesOnly.value
  void withBusy('create', async () => {
    const outcome = await props.intents.create(name, rows.value)
    if (outcome.status === 'error') createError.value = outcome.message
    else if (outcome.status === 'success') {
      createError.value = NO_TEXT
      if (newName.value.trim() === name) newName.value = ''
      // Show the new tag, unless the user has already moved on to a different search.
      if (filter.value === previousFilter && aliasesOnly.value === previousAliases) {
        filter.value = ''
        aliasesOnly.value = false
      }
    }
  })
}

const nameChanged = computed(() => {
  const next = nameDraft.value.trim()
  return !!next && next !== aliasTag.value?.name
})

/** The tag to merge into: the user typed its name, or the server found it when it refused the rename. */
const taken = computed(() => {
  const tag = aliasTag.value
  // A refusal counts while the field still has the refused name.
  const refused = tag?.nameTaken?.name === nameDraft.value.trim() ? tag.nameTaken : null
  const id = takenBy.value ?? refused?.tagId
  return tag && id ? rows.value.find(row => row.id === id && row.id !== tag.id) ?? null : null
})
const nameError = computed(() => taken.value ? t('tags.nameTaken', { name: taken.value.name }) : changeError.value())

/** The color last picked, while it is saved. */
const picked = shallowRef<{ tagId: string; color: string; base: AcknowledgedField } | null>(null)
const shownColor = computed(() => picked.value?.tagId === aliasTag.value?.id && picked.value
  ? picked.value.color : aliasTag.value?.color ?? '')

async function pickColor(color: string): Promise<void> {
  if (!aliasTag.value) return
  const saving = picked.value !== null
  picked.value = { tagId: aliasTag.value.id, color, base: aliasTag.value.base.color }
  if (saving) return
  while (picked.value) {
    const next: NonNullable<typeof picked.value> = picked.value
    const outcome = await props.intents.setField(next.tagId, 'color', next.color, next.base)
    if (aliasTagId.value === next.tagId) colorError.value = outcome.status === 'error' ? outcome.message : NO_TEXT
    if (picked.value === next) picked.value = null
  }
}

function renameTag(): void {
  const tag = aliasTag.value
  if (!tag || !nameChanged.value) return
  const name = nameDraft.value.trim()
  takenBy.value = holderOf(name, tag.id)?.id ?? null
  if (takenBy.value) return
  nameDraft.value = name
  void withBusy('rename', async () => {
    const outcome = await props.intents.setField(tag.id, 'name', name, nameBase.value ?? tag.base.name)
    if (aliasTagId.value !== tag.id) return
    changeError.value = outcome.status === 'error' ? outcome.message : NO_TEXT
    // Not saved: the next try still starts from the name that the user saw.
    if (outcome.status === 'error') return
    nameBase.value = null
  })
}

function mergeIntoTaken(): void {
  const source = aliasTag.value
  const target = taken.value
  if (!source || !target) return
  const trigger = aliasTrigger.value
  aliasTagId.value = null
  aliasTrigger.value = null
  mergeTrigger.value = trigger
  mergeFilter.value = ''
  mergeTargetId.value = target.id
  mergeSourceId.value = source.id
}

function focusNameInput(): void {
  rootEl.value?.querySelector<HTMLInputElement>('#tags-page-name-input')?.focus()
}

function focusMergeFilter(): void {
  rootEl.value?.querySelector<HTMLInputElement>('#tags-page-merge-filter')?.focus()
}

function focusMergeConfirm(): void {
  // A held Enter on the picker must never activate the destructive action.
  rootEl.value?.querySelector<HTMLElement>('#tags-page-merge-confirm-text')?.focus()
}

function clearAliasActionErrors(): void {
  changeError.value = NO_TEXT
  colorError.value = NO_TEXT
  takenBy.value = null
  aliasAddError.value = NO_TEXT
  aliasRemoveError.value = NO_TEXT
  aliasDeleteError.value = NO_TEXT
}

function addAlias(): void {
  const tag = aliasTag.value
  if (!tag) return
  const tagId = tag.id
  const draft = aliasDraft.value
  void withBusy('alias-add', async () => {
    const outcome = await props.intents.addAlias(tagId, draft)
    if (aliasTagId.value !== tagId) return
    if (outcome.status === 'error') aliasAddError.value = outcome.message
    else if (outcome.status === 'success') {
      aliasAddError.value = NO_TEXT
      if (aliasDraft.value === draft) aliasDraft.value = ''
    }
  })
}

/** Enter is equivalent to Add alias, except during IME composition. */
function onAliasInputEnter(event: KeyboardEvent): void {
  if (event.isComposing) return
  event.preventDefault()
  if (!aliasDraft.value.trim()) return
  addAlias()
}

function removeAlias(alias: string): void {
  const tag = aliasTag.value
  if (!tag) return
  const tagId = tag.id
  void withBusy(`alias-remove:${alias}`, async () => {
    const outcome = await props.intents.removeAlias(tagId, alias)
    if (aliasTagId.value !== tagId) return
    if (outcome.status === 'error') aliasRemoveError.value = outcome.message
    else if (outcome.status === 'success') aliasRemoveError.value = NO_TEXT
  })
}

function removeTag(): void {
  const tag = aliasTag.value
  if (!tag) return
  const tagId = tag.id
  void withBusy('alias-delete', async () => {
    const outcome = await props.intents.remove(tagId, tag.name)
    if (aliasTagId.value !== tagId) return
    if (outcome.status === 'error') aliasDeleteError.value = outcome.message
    else if (outcome.status === 'success') aliasDeleteError.value = NO_TEXT
  })
}

function previewMatch(): void {
  const { target } = mergeResults.value
  if (target) pickMergeTarget(target.id)
}

function pickMergeTarget(id: string): void {
  mergeTargetId.value = id
  void nextTick(() => {
    if (mergeTargetId.value === id) focusMergeConfirm()
  })
}

function backToMergePick(): void {
  mergeTargetId.value = null
  void nextTick(() => focusMergeFilter())
}

function confirmMerge(): void {
  const source = mergeSource.value
  const target = mergeTarget.value
  if (!source || !target) return
  const sourceId = source.id
  const targetId = target.id
  const query = results.value.needle && results.value.matches.some(({ row }) => row.id === sourceId)
    ? filter.value : null
  void withBusy('merge', async () => {
    const outcome = await props.intents.merge(sourceId, targetId)
    // A queued merge hides the source before the server returns its aliases
    // on the target. Follow the kept name if the filter went empty.
    if (outcome.status === 'success' && query !== null && filter.value === query && !results.value.matches.length) {
      filter.value = target.name
      if (!target.aliases.length) aliasesOnly.value = false
    }
    if (mergeSourceId.value !== sourceId || mergeTargetId.value !== targetId) return
    if (outcome.status === 'error') mergeError.value = outcome.message
    else if (outcome.status === 'success') closeMerge()
  })
}

watch(aliasTagId, (id) => {
  clearAliasActionErrors()
  if (id) void nextTick(focusNameInput)
})

// A name field that the user did not change follows a rename from elsewhere.
watch(aliasTag, (tag, before) => {
  if (!tag || tag.id !== before?.id || (nameDraft.value !== before.name && nameDraft.value !== tag.name)) return
  nameDraft.value = tag.name
  nameBase.value = tag.base.name
})

watch(nameDraft, () => {
  takenBy.value = null
})

// A tag deleted or merged here or elsewhere closes its dialogs.
watch(rows, (next) => {
  refreshError.value = ''
  const gone = (id: string | null) => id !== null && !next.some(row => row.id === id)
  if (gone(aliasTagId.value)) closeAlias()
  if (gone(mergeSourceId.value)) closeMerge()
  else if (gone(mergeTargetId.value)) backToMergePick()
})

watch(mergeSourceId, (id) => {
  mergeError.value = NO_TEXT
  if (!id) return
  void nextTick(() => {
    if (mergeTargetId.value) focusMergeConfirm()
    else focusMergeFilter()
  })
})

watch(mergeTargetId, () => {
  mergeError.value = NO_TEXT
})

onMounted(() => {
  // Owner-scoped callback slot, not component state. Vue forbids assigning
  // to props, but this sink is a WeakMap handle the session owns.
  // eslint-disable-next-line vue/no-mutating-props -- refresh sink protocol
  if (props.refreshSink) props.refreshSink.set = showRefreshFailure
  unregisterAlias = registerTagsAliasCloser(closeAliasFor)
  unregisterMerge = registerTagsMergeCloser(closeMergeFor)
  stopAnswers = watchTagAnswers(() => void props.intents.refresh(), () => props.intents.queueChanged())
})

onUnmounted(() => {
  // eslint-disable-next-line vue/no-mutating-props -- refresh sink protocol
  if (props.refreshSink?.set === showRefreshFailure) props.refreshSink.set = null
  stopAnswers?.()
  unregisterAlias?.()
  unregisterMerge?.()
  unregisterAlias = null
  unregisterMerge = null
})
</script>

<template>
  <div ref="rootEl" class="tags-page" data-prks-tags-page>
    <PrksListHeader :link="TAGS_LINK">
      <template #count>
        <DirectoryAliasScope
          v-model="aliasesOnly"
          :available="!!aliased.length"
          :total="rows.length"
          :shown="results.matches.length"
          :filter="results.needle"
        />
      </template>
      <template v-if="rows.length || filter" #search>
        <PrksNameFilter v-model="filter" input-id="tags-page-filter" @submit="openMatch" />
      </template>
      <template #actions>
        <PrksButton
          id="tags-page-new"
          ref="addButton"
          icon="plus"
          variant="primary"
          data-prks-edit
          :compact-label="t('tags.new')"
          :aria-expanded="adding"
          @click="toggleAdding"
        />
      </template>
      <div v-if="adding" class="publishers-page__add" data-prks-edit @keydown.esc="closeAdding">
        <div class="publishers-page__add-row">
          <input
            id="tags-page-new-name"
            ref="newNameInput"
            v-model="newName"
            type="text"
            class="prks-input"
            maxlength="200"
            enterkeyhint="done"
            :placeholder="t('tags.newName')"
            autocomplete="off"
            :aria-label="t('tags.newName')"
            :aria-invalid="createError() ? 'true' : undefined"
            :aria-describedby="createError() ? 'tags-page-create-error' : undefined"
            @keydown.enter="onNameEnter($event, 'create', createTag)"
          >
          <PrksButton
            id="tags-page-add-btn"
            icon="plus"
            :busy="actionBusy('create')"
            :disabled="actionBlocked('create')"
            :busy-label="t('common.status.adding')"
            @click="createTag"
          >
            {{ t('aliases.addShort') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-if="createError()" id="tags-page-create-error" tone="error" status>
          {{ createError() }}
        </PrksInlineMessage>
      </div>
    </PrksListHeader>
    <PrksInlineMessage v-if="refreshError" tone="error" status data-tags-refresh-error>
      {{ refreshError }}
    </PrksInlineMessage>
    <div id="tags-page-cloud" class="tags-page__list">
      <PrksState v-if="!rows.length" kind="empty" :heading="t('tags.empty.heading')" :message="readOnly ? undefined : t('tags.empty.message')">
        <PrksButton v-if="!readOnly" id="tags-page-empty-new" icon="plus" variant="primary" @click="startAdding">{{ t('tags.new') }}</PrksButton>
      </PrksState>
      <p v-else-if="!results.matches.length" class="tags-page__empty">{{ aliasesOnly ? t('aliases.noMatches') : t('tags.noResults') }}</p>
      <template v-for="(group, index) in groups" :key="index">
        <h2 v-if="group.label" class="tags-group">{{ group.label }}</h2>
        <span
          v-for="{ row, matchedAlias } in group.items"
          :key="row.id"
          class="tags-page__row"
          :style="chipStyle(row)"
        >
          <span
            class="tags-page__nav"
            role="button"
            tabindex="0"
            :data-prks-route="row.searchHash"
            data-prks-middleclick-nav="1"
            :data-tag-nav="row.encodedName"
            :data-name-target="results.target?.id === row.id || undefined"
            @keydown="onTagKeydown(row, $event)"
          >
            <span class="tags-page__label">
              <span class="tags-page__name">{{ row.name }}</span>
              <DirectoryAliasNames v-if="aliasesOnly" :names="row.aliases" :match="matchedAlias" />
              <span v-else-if="matchedAlias" class="meta-row">{{ t('aliases.matchedAlias', { alias: matchedAlias }) }}</span>
            </span>
            <span class="tags-page__counts" :title="usage(row)" aria-hidden="true">
              <span v-if="row.workCount || !row.folderCount"><PrksIcon name="fileText" size="sm" />{{ formatters().number(row.workCount) }}</span>
              <span v-if="row.folderCount"><PrksIcon name="folder" size="sm" />{{ formatters().number(row.folderCount) }}</span>
            </span>
            <span class="prks-sr-only">{{ usage(row) }}</span>
          </span>
          <PrksIconButton
            :label="t('aliases.editFor', { name: row.name })"
            :title="t('tags.editTitle')"
            :data-tag-alias-edit="row.id"
            @click="openAlias(row, $event)"
          >
            <PrksIcon name="pencil" size="nav" />
          </PrksIconButton>
          <PrksIconButton
            :label="t('tags.mergeNamed', { name: row.name })"
            :title="t('tags.mergeInto')"
            :data-tag-merge="row.id"
            @click="openMerge(row, $event)"
          >
            <PrksIcon name="merge" size="nav" />
          </PrksIconButton>
        </span>
      </template>
    </div>

    <div
      v-if="aliasTag"
      id="tags-page-alias-backdrop"
      class="modal-backdrop tags-page-alias-backdrop"
      role="presentation"
      @click.self="closeAlias"
    >
      <div
        id="tags-page-alias-modal"
        class="modal tags-page-alias-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tags-page-alias-heading"
        tabindex="-1"
      >
        <div class="modal-header">
          <h2 id="tags-page-alias-heading">{{ t('tags.editTitle') }}</h2>
          <PrksIconButton
            id="tags-page-alias-modal-close"
            class="close-btn"
            :label="t('common.action.close')"
            @click="closeAlias"
          >
            <PrksIcon name="x" size="nav" />
          </PrksIconButton>
        </div>
        <div class="modal-body modal-body--scroll tags-page-alias-modal__body">
          <PrksField
            v-slot="{ labelledBy, describedBy }"
            :label="t('tags.name')"
            for-id="tags-page-name-input"
            :error="nameError"
          >
            <div class="tags-page-rename">
              <input
                id="tags-page-name-input"
                v-model="nameDraft"
                type="text"
                class="prks-input"
                maxlength="200"
                enterkeyhint="done"
                autocomplete="off"
                :aria-labelledby="labelledBy"
                :aria-describedby="describedBy"
                :aria-invalid="nameError ? 'true' : undefined"
                @keydown.enter="onNameEnter($event, 'rename', renameTag)"
              >
              <PrksButton
                id="tags-page-rename-btn"
                variant="secondary"
                :busy="actionBusy('rename')"
                :disabled="actionBlocked('rename') || !nameChanged"
                :busy-label="t('common.status.saving')"
                @click="renameTag"
              >
                {{ t('tags.rename') }}
              </PrksButton>
            </div>
          </PrksField>
          <PrksButton
            v-if="taken"
            id="tags-page-merge-taken"
            class="tags-page-merge-taken"
            icon="merge"
            variant="secondary"
            @click="mergeIntoTaken"
          >
            {{ t('tags.mergeWith', { name: taken.name }) }}
          </PrksButton>
          <TagColorPicker :color="shownColor" :own-color="aliasTag.color" @pick="pickColor" />
          <PrksInlineMessage v-if="colorError()" tone="error" status>{{ colorError() }}</PrksInlineMessage>
          <h3 id="tags-page-other-names" class="prks-field__label">{{ t('tags.otherNames') }}</h3>
          <div class="tags-page-alias-add">
            <input
              id="tags-page-alias-input"
              v-model="aliasDraft"
              type="text"
              class="prks-input"
              maxlength="120"
              enterkeyhint="done"
              :placeholder="t('aliases.newPlaceholder')"
              autocomplete="off"
              :aria-label="t('aliases.new')"
              @keydown.enter="onAliasInputEnter"
              :aria-invalid="aliasAddError() ? 'true' : undefined"
              :aria-describedby="aliasAddError() ? 'tags-page-alias-add-error' : undefined"
            >
            <PrksButton
              id="tags-page-alias-add-btn"
              icon="plus"
              :aria-label="actionBusy('alias-add') ? t('common.status.adding') : t('aliases.add')"
              variant="secondary"
              :busy="actionBusy('alias-add')"
              :disabled="actionBlocked('alias-add')"
              :busy-label="t('common.status.adding')"
              @click="addAlias"
            >
              {{ t('aliases.addShort') }}
            </PrksButton>
          </div>
          <PrksInlineMessage
            v-if="aliasAddError()"
            id="tags-page-alias-add-error"
            tone="error"
            status
            data-tags-alias-add-error
          >
            {{ aliasAddError() }}
          </PrksInlineMessage>
          <div class="tags-page-alias-records">
            <p class="modal-helper">{{ t('tags.aliasHelp') }}</p>
            <ul id="tags-page-alias-list" class="tags-page-alias-list" aria-labelledby="tags-page-other-names">
              <li v-if="!aliasTag.aliases.length" class="tags-page-alias-list__none">{{ t('aliases.none') }}</li>
              <li v-for="alias in aliasTag.aliases" :key="alias" class="tags-page-alias-list__item">
                <span class="tags-page-alias-list__text">{{ alias }}</span>
                <PrksIconButton
                  variant="danger"
                  :class="{ 'tags-page-alias-remove--busy': actionBusy(`alias-remove:${alias}`) }"
                  :data-alias-remove="alias"
                  :label="t('aliases.removeAlias', { alias })"
                  :title="t('aliases.remove')"
                  :busy="actionBusy(`alias-remove:${alias}`)"
                  :disabled="actionBlocked(`alias-remove:${alias}`)"
                  :busy-label="t('common.status.removing')"
                  @click="removeAlias(alias)"
                >
                  <PrksIcon name="x" size="nav" />
                </PrksIconButton>
              </li>
            </ul>
            <PrksInlineMessage
              v-if="aliasRemoveError()"
              id="tags-page-alias-remove-error"
              tone="error"
              status
              data-tags-alias-remove-error
            >
              {{ aliasRemoveError() }}
            </PrksInlineMessage>
          </div>
        </div>
        <div class="tags-page-edit-footer">
          <PrksInlineMessage
            v-if="aliasDeleteError()"
            id="tags-page-alias-delete-error"
            tone="error"
            status
            data-tags-alias-delete-error
          >
            {{ aliasDeleteError() }}
          </PrksInlineMessage>
          <PrksButton
            id="tags-page-alias-delete-btn"
            icon="trash"
            variant="quiet-danger"
            :busy="actionBusy('alias-delete')"
            :disabled="actionBlocked('alias-delete')"
            :busy-label="t('common.status.deleting')"
            @click="removeTag"
          >
            {{ t('tags.deleteTag') }}
          </PrksButton>
        </div>
      </div>
    </div>

    <div
      v-if="mergeSource"
      id="tags-page-merge-backdrop"
      class="modal-backdrop tags-page-merge-backdrop"
      role="presentation"
      @click.self="closeMerge"
    >
      <div
        id="tags-page-merge-modal"
        class="modal tags-page-merge-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tags-page-merge-heading"
        tabindex="-1"
      >
        <div class="modal-header">
          <h2 id="tags-page-merge-heading">{{ t('tags.mergeTitle') }}</h2>
          <PrksIconButton
            id="tags-page-merge-modal-close"
            class="close-btn"
            :label="t('common.action.close')"
            @click="closeMerge"
          >
            <PrksIcon name="x" size="nav" />
          </PrksIconButton>
        </div>
        <div class="modal-body modal-body--scroll tags-page-merge-modal__body">
          <I18nText v-if="!mergeTarget" id="tags-page-merge-source-label" tag="p" class="tags-page-merge-source-label" keypath="tags.merging">
            <template #name><strong>{{ mergeSource.name }}</strong></template>
          </I18nText>
          <div v-if="!mergeTarget" id="tags-page-merge-pick">
            <label class="tags-page-merge-filter-label" for="tags-page-merge-filter">{{ t('tags.mergeTarget') }}</label>
            <PrksNameFilter
              v-model="mergeFilter"
              input-id="tags-page-merge-filter"
              class="tags-page-merge-filter"
              :label="t('tags.filterTargets')"
              @submit="previewMatch"
            />
            <ul id="tags-page-merge-target-list" class="tags-page-merge-list">
              <li v-if="!mergeResults.matches.length" class="tags-page-merge-list__none">
                {{ t('tags.noMatch') }}
              </li>
              <li v-for="{ row: candidate, matchedAlias } in mergeResults.matches" :key="candidate.id" class="tags-page-merge-list__item">
                <PrksButton
                  variant="secondary"
                  class="tags-page-merge-pick-btn"
                  :data-tag-merge-pick="candidate.id"
                  :data-name-target="mergeResults.target?.id === candidate.id || undefined"
                  :style="{ '--tag-accent': candidate.color }"
                  @click="pickMergeTarget(candidate.id)"
                >
                  <span class="tags-page-merge-name">
                    {{ candidate.name }}
                    <span v-if="matchedAlias" class="meta-row">{{ t('aliases.matchedAlias', { alias: matchedAlias }) }}</span>
                  </span>
                  <span class="tags-page-merge-usage">{{ usage(candidate) }}</span>
                  <PrksIcon name="chevronRight" size="sm" />
                </PrksButton>
              </li>
            </ul>
          </div>
          <div v-else id="tags-page-merge-confirm" class="tags-page-merge-confirm">
            <div id="tags-page-merge-confirm-text" tabindex="-1" class="tags-page-merge-confirm-text">
              <dl>
                <div
                  v-for="{ tag, label } in [
                    { tag: mergeSource, label: t('tags.mergeAlias') },
                    { tag: mergeTarget, label: t('tags.mergeKeep') },
                  ]"
                  :key="tag.id"
                  class="tags-page-merge-summary"
                  :style="chipStyle(tag)"
                >
                  <dt>{{ label }}</dt>
                  <dd>
                    <strong class="tags-page-merge-name">{{ tag.name }}</strong>
                    <span class="tags-page-merge-usage">{{ usage(tag) }}</span>
                  </dd>
                </div>
              </dl>
              <p>{{ t('tags.mergeConfirm') }}</p>
            </div>
            <PrksInlineMessage
              v-if="mergeError()"
              id="tags-page-merge-error"
              tone="error"
              status
              data-tags-merge-error
            >
              {{ mergeError() }}
            </PrksInlineMessage>
            <div class="tags-page-merge-confirm-actions">
              <PrksButton
                id="tags-page-merge-back-btn"
                icon="chevronLeft"
                variant="secondary"
                :disabled="actionBusy('merge') || actionBlocked('merge')"
                @click="backToMergePick"
              >
                {{ t('common.action.back') }}
              </PrksButton>
              <PrksButton
                id="tags-page-merge-confirm-btn"
                icon="merge"
                variant="primary"
                :busy="actionBusy('merge')"
                :disabled="actionBlocked('merge')"
                :busy-label="t('tags.mergingBusy')"
                @click="confirmMerge"
              >
                {{ t('tags.merge') }}
              </PrksButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tags-group {
  grid-column: 1 / -1;
  margin: var(--space-md) 0 var(--space-xs);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.tags-page__row > button { flex-shrink: 0; }
.tags-page-rename { display: flex; align-items: center; gap: var(--space-sm); }
.tags-page-rename .prks-input { flex: 1; min-width: 0; }
.tags-page-merge-taken { align-self: flex-start; margin: var(--space-xs) 0 var(--space-md); }
#tags-page-other-names { margin: var(--space-md) 0 var(--space-xs); }
.tags-page-edit-footer { padding: var(--space-sm) var(--space-md); border-top: 1px solid var(--border); }
</style>
