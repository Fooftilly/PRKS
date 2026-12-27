<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import DirectoryAliasScope from '../DirectoryAliasScope.vue'
import DirectoryAliasNames from '../DirectoryAliasNames.vue'
import PrksField from '../../components/PrksField.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { PUBLISHERS_LINK } from '../../app-shell/catalog'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksState from '../../components/PrksState.vue'
import { formatters, NO_TEXT, t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { readOnly } from '../library-role/role'
import { registerPublishersAliasCloser } from './closers'
import type { PublishersIntents } from './intents'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { directoryMatches } from '../name-filter'
import type { PublisherRow } from './projection'
import { usePublishersCatalog } from './usePublishersCatalog'

const props = defineProps<{
  intents: PublishersIntents
}>()

const { rows, loaded, loading, loadError, refreshError, retry } = usePublishersCatalog()

const { actionBusy, actionBlocked, withBusy } = usePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const newNameInput = ref<HTMLInputElement | null>(null)
const adding = ref(false)
const addButton = ref<InstanceType<typeof PrksButton> | null>(null)
const draftName = ref('')
const filter = ref('')
const aliasesOnly = ref(false)
const aliased = computed(() => rows.value.filter(row => row.aliases.length > 0))
const results = computed(() => directoryMatches(aliasesOnly.value ? aliased.value : rows.value, filter.value))
const aliasPublisherId = ref<string | null>(null)
const aliasDraft = ref('')
const nameDraft = ref('')
const aliasTrigger = ref<HTMLElement | null>(null)
const createError = shallowRef<LiveText>(NO_TEXT)
const renameError = shallowRef<LiveText>(NO_TEXT)
const aliasAddError = shallowRef<LiveText>(NO_TEXT)
const aliasRemoveError = shallowRef<LiveText>(NO_TEXT)
const aliasDeleteError = shallowRef<LiveText>(NO_TEXT)
// Open and close each start a new alias editing session. A late write applies
// only to the session that submitted it.
let aliasSession = 0
const aliasPublisher = computed(() => rows.value.find((row) => row.id === aliasPublisherId.value) ?? null)
let unregisterAlias: (() => void) | null = null

function aliasDescription(row: PublisherRow, matchedAlias?: string): string | undefined {
  if (aliasesOnly.value) return t('aliases.names', { names: formatters().list(row.aliases, 'unit') })
  return matchedAlias ? t('aliases.matchedAlias', { alias: matchedAlias }) : undefined
}

function openMatch(): void {
  const { target } = results.value
  if (target) props.intents.openPublisher(target.name)
}

function aliasEditButton(publisherId: string): HTMLElement | null {
  const root = rootEl.value
  if (!root) return null
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(publisherId) : publisherId
  const node = root.querySelector(`[data-publisher-alias-edit="${escaped}"]`)
  return node instanceof HTMLElement ? node : null
}

function restoreFocus(trigger: HTMLElement | null, fallback: HTMLElement | null): void {
  const root = rootEl.value
  const target = trigger && trigger.isConnected && root?.contains(trigger) ? trigger : fallback
  if (!target || typeof target.focus !== 'function') return
  try {
    target.focus()
  } catch {
    /* The control may already be gone. */
  }
}

function advanceAliasSession(): void {
  aliasSession += 1
}

function aliasOutcomeCurrent(publisherId: string, session: number): boolean {
  return aliasPublisherId.value === publisherId && aliasSession === session
}

function closeAlias(): void {
  const publisherId = aliasPublisherId.value
  if (!publisherId) return
  advanceAliasSession()
  const trigger = aliasTrigger.value
  aliasPublisherId.value = null
  aliasDraft.value = ''
  aliasTrigger.value = null
  // Removing the matching alias can take the original row out of the results.
  void nextTick(() => {
    const search = rootEl.value?.querySelector<HTMLInputElement>('#publishers-page-filter')
    restoreFocus(trigger, aliasEditButton(publisherId) ?? search ?? rootEl.value?.querySelector<HTMLElement>('#publishers-page-new') ?? null)
  })
}

function openAlias(row: PublisherRow, event: MouseEvent): void {
  advanceAliasSession()
  aliasTrigger.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  aliasDraft.value = ''
  nameDraft.value = row.name
  aliasPublisherId.value = row.id
}

function onRowKeydown(row: PublisherRow, event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  props.intents.openPublisher(row.name)
}

function focusAliasInput(): void {
  rootEl.value?.querySelector<HTMLInputElement>('#publishers-page-alias-input')?.focus()
}

function clearAliasActionErrors(): void {
  renameError.value = NO_TEXT
  aliasAddError.value = NO_TEXT
  aliasRemoveError.value = NO_TEXT
  aliasDeleteError.value = NO_TEXT
}

/** Enter is equivalent to the field's Add button, except during IME composition. */
function onAddEnter(event: KeyboardEvent, action: 'create' | 'rename' | 'alias-add', run: () => void): void {
  if (event.isComposing) return
  event.preventDefault()
  if (!event.repeat && !actionBlocked(action)) run()
}

function toggleAdding(): void {
  adding.value = !adding.value
  if (adding.value) void nextTick(() => newNameInput.value?.focus())
}

function closeAdding(event: KeyboardEvent): void {
  if (event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  adding.value = false
  addButton.value?.focus()
}

function createPublisher(): void {
  const name = draftName.value
  const previousFilter = filter.value
  const previousAliases = aliasesOnly.value
  void withBusy('create', async () => {
    const outcome = await props.intents.create(name)
    if (outcome.status === 'error') createError.value = outcome.message
    else if (outcome.status === 'success') {
      createError.value = NO_TEXT
      if (draftName.value === name) draftName.value = ''
      // A new publisher has no aliases. Reveal it unless the user has
      // already moved on to a different search.
      if (filter.value === previousFilter && aliasesOnly.value === previousAliases) {
        filter.value = ''
        aliasesOnly.value = false
      }
    }
  })
}

const deleteBlocked = computed(() => {
  const count = aliasPublisher.value?.workCount ?? 0
  return count ? t('publishers.deleteBlocked', { count }) : ''
})

const nameChanged = computed(() => {
  const next = nameDraft.value.trim()
  return !!next && next !== aliasPublisher.value?.name
})

function renamePublisher(): void {
  const publisher = aliasPublisher.value
  if (!publisher || !nameChanged.value) return
  const publisherId = publisher.id
  const draft = nameDraft.value
  const session = aliasSession
  void withBusy('rename', async () => {
    const outcome = await props.intents.rename(publisherId, draft)
    if (!aliasOutcomeCurrent(publisherId, session)) return
    if (outcome.status === 'error') renameError.value = outcome.message
    else if (outcome.status === 'success') {
      renameError.value = NO_TEXT
      if (nameDraft.value === draft) nameDraft.value = draft.trim()
    }
  })
}

function addAlias(): void {
  const publisher = aliasPublisher.value
  if (!publisher) return
  const publisherId = publisher.id
  const draft = aliasDraft.value
  const session = aliasSession
  void withBusy('alias-add', async () => {
    const outcome = await props.intents.addAlias(publisherId, draft)
    if (!aliasOutcomeCurrent(publisherId, session)) return
    if (outcome.status === 'error') aliasAddError.value = outcome.message
    else if (outcome.status === 'success') {
      aliasAddError.value = NO_TEXT
      if (aliasDraft.value === draft) aliasDraft.value = ''
    }
  })
}

function removeAlias(alias: string): void {
  const publisher = aliasPublisher.value
  if (!publisher) return
  const publisherId = publisher.id
  const session = aliasSession
  void withBusy(`alias-remove:${alias}`, async () => {
    const outcome = await props.intents.removeAlias(publisherId, alias)
    if (!aliasOutcomeCurrent(publisherId, session)) return
    if (outcome.status === 'error') aliasRemoveError.value = outcome.message
    else if (outcome.status === 'success') aliasRemoveError.value = NO_TEXT
  })
}

function removePublisher(): void {
  const publisher = aliasPublisher.value
  if (!publisher) return
  const publisherId = publisher.id
  const session = aliasSession
  void withBusy('delete', async () => {
    const outcome = await props.intents.remove(publisherId, publisher.name)
    if (!aliasOutcomeCurrent(publisherId, session)) return
    if (outcome.status === 'error') aliasDeleteError.value = outcome.message
    else if (outcome.status === 'success') aliasDeleteError.value = NO_TEXT
  })
}

watch(aliasPublisherId, (id) => {
  clearAliasActionErrors()
  if (!id) return
  void nextTick(() => focusAliasInput())
})

// A name field that the user did not change follows a rename from elsewhere.
watch(() => aliasPublisher.value?.name, (name, before) => {
  if (name && nameDraft.value === before) nameDraft.value = name
})

// A publisher deleted here or in another pane closes its alias dialog.
watch(rows, (next) => {
  const id = aliasPublisherId.value
  if (id && !next.some((row) => row.id === id)) closeAlias()
})

onMounted(() => {
  unregisterAlias = registerPublishersAliasCloser(closeAlias)
})

onUnmounted(() => {
  unregisterAlias?.()
  unregisterAlias = null
})
</script>

<template>
  <div ref="rootEl" class="tags-page publishers-page" data-prks-publishers-page>
    <PrksListHeader :link="PUBLISHERS_LINK">
      <template v-if="loaded" #count>
        <DirectoryAliasScope
          v-model="aliasesOnly"
          :available="!!aliased.length"
          :total="rows.length"
          :shown="results.matches.length"
          :filter="results.needle"
        />
      </template>
      <template v-if="loaded && (rows.length || filter)" #search>
        <PrksNameFilter v-model="filter" input-id="publishers-page-filter" @submit="openMatch" />
      </template>
      <template #actions>
        <PrksButton
          id="publishers-page-new"
          ref="addButton"
          icon="plus"
          variant="primary"
          data-prks-edit
          :compact-label="t('publishers.new')"
          :aria-expanded="adding"
          @click="toggleAdding"
        />
      </template>
      <div v-if="adding" class="publishers-page__add" data-prks-edit @keydown.esc="closeAdding">
        <div class="publishers-page__add-row">
          <input
            id="publishers-page-new-name"
            ref="newNameInput"
            v-model="draftName"
            type="text"
            class="prks-input"
            maxlength="200"
            :placeholder="t('publishers.newName')"
            autocomplete="off"
            :aria-label="t('publishers.newName')"
            :aria-invalid="createError() ? 'true' : undefined"
            :aria-describedby="createError() ? 'publishers-page-create-error' : undefined"
            @keydown.enter="onAddEnter($event, 'create', createPublisher)"
          >
          <PrksButton
            id="publishers-page-add-btn"
            icon="plus"
            :busy="actionBusy('create')"
            :disabled="actionBlocked('create')"
            :busy-label="t('common.status.adding')"
            @click="createPublisher"
          >
            {{ t('publishers.add') }}
          </PrksButton>
        </div>
        <PrksInlineMessage
          v-if="createError()"
          id="publishers-page-create-error"
          tone="error"
          status
          data-publishers-create-error
        >
          {{ createError() }}
        </PrksInlineMessage>
      </div>
    </PrksListHeader>
    <PrksInlineMessage v-if="refreshError" tone="error" status data-publishers-refresh-error>
      {{ refreshError }}
    </PrksInlineMessage>
    <PrksState v-if="loading" kind="loading" :message="t('publishers.loading')" data-publishers-loading />
    <PrksPageState
      v-else-if="loadError"
      kind="failed"
      level="h2"
      :reason="loadError"
      :page="t('routes.publishers.title')"
      :on-retry="retry"
      data-publishers-load-error
    />
    <div v-if="loaded" id="publishers-page-cloud" class="publishers-page__list">
      <p v-if="!rows.length" class="tags-page__empty publishers-page__empty">
        {{ t(readOnly ? 'libraryRole.noPublishers' : 'publishers.empty') }}
      </p>
      <p v-else-if="!results.matches.length" class="publishers-page__empty">{{ aliasesOnly ? t('aliases.noMatches') : t('publishers.noMatches') }}</p>
      <div
        v-for="{ row, matchedAlias } in results.matches"
        :key="row.id"
        class="publishers-page__list-item"
      >
        <div
          class="publishers-page__list-main"
          role="button"
          tabindex="0"
          :data-prks-route="row.searchHash"
          data-prks-middleclick-nav="1"
          :data-publisher-nav="row.encodedName"
          :data-name-target="results.target?.id === row.id || undefined"
          :aria-label="t('publishers.viewFiles', { name: row.name })"
          :aria-description="aliasDescription(row, matchedAlias)"
          @keydown="onRowKeydown(row, $event)"
        >
          <span class="publishers-page__name">{{ row.name }}</span>
          <DirectoryAliasNames v-if="aliasesOnly" class="publishers-page__match" :names="row.aliases" :match="matchedAlias" />
          <span v-else-if="matchedAlias" class="meta-row publishers-page__match">
            {{ t('aliases.matchedAlias', { alias: matchedAlias }) }}
          </span>
          <span class="meta-row publishers-page__list-stats">{{ aliasesOnly ? t('publishers.files', { count: row.workCount }) : row.stats }}</span>
          <PrksIcon class="publishers-page__arrow" name="chevronRight" size="sm" />
        </div>
        <div class="publishers-page__list-actions">
          <PrksButton
            icon="pencil"
            :compact-label="t('common.action.edit')"
            class="publishers-page__alias-btn"
            :data-publisher-alias-edit="row.id"
            :aria-label="t('aliases.editFor', { name: row.name })"
            @click.stop="openAlias(row, $event)"
          />
        </div>
      </div>
    </div>

    <div
      v-if="aliasPublisher"
      id="publishers-page-alias-backdrop"
      class="modal-backdrop tags-page-alias-backdrop"
      role="presentation"
      @click.self="closeAlias"
    >
      <div
        id="publishers-page-alias-modal"
        class="modal tags-page-alias-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="publishers-page-alias-heading"
        tabindex="-1"
      >
        <div class="modal-header">
          <h2 id="publishers-page-alias-heading">{{ t('publishers.editTitle') }}</h2>
          <div class="tags-page-alias-modal__actions">
            <PrksButton
              id="publishers-page-delete-btn"
              icon="trash"
              variant="quiet-danger"
              :compact-label="t('publishers.deletePublisher')"
              :title="deleteBlocked || t('publishers.deletePublisher')"
              :aria-describedby="deleteBlocked ? 'publishers-page-delete-blocked' : undefined"
              :busy="actionBusy('delete')"
              :disabled="actionBlocked('delete') || !!deleteBlocked"
              :busy-label="t('common.status.deleting')"
              @click="removePublisher"
            />
            <PrksIconButton
              id="publishers-page-alias-modal-close"
              class="close-btn"
              :label="t('common.action.close')"
              @click="closeAlias"
            >
              <PrksIcon name="x" size="nav" />
            </PrksIconButton>
          </div>
        </div>
        <div class="modal-body modal-body--scroll tags-page-alias-modal__body">
          <PrksInlineMessage
            v-if="aliasDeleteError()"
            id="publishers-page-delete-error"
            tone="error"
            status
            data-publishers-delete-error
          >
            {{ aliasDeleteError() }}
          </PrksInlineMessage>
          <PrksField
            v-slot="{ labelledBy, describedBy }"
            :label="t('publishers.name')"
            for-id="publishers-page-name-input"
            :help="t('publishers.renameHelp')"
            :error="renameError()"
          >
            <div class="publishers-page-rename">
              <input
                id="publishers-page-name-input"
                v-model="nameDraft"
                type="text"
                class="prks-input"
                maxlength="200"
                enterkeyhint="done"
                autocomplete="off"
                :aria-labelledby="labelledBy"
                :aria-describedby="describedBy"
                :aria-invalid="renameError() ? 'true' : undefined"
                @keydown.enter="onAddEnter($event, 'rename', renamePublisher)"
              >
              <PrksButton
                id="publishers-page-rename-btn"
                variant="secondary"
                :busy="actionBusy('rename')"
                :disabled="actionBlocked('rename') || !nameChanged"
                :busy-label="t('common.status.saving')"
                @click="renamePublisher"
              >
                {{ t('publishers.rename') }}
              </PrksButton>
            </div>
          </PrksField>
          <div class="tags-page-alias-add">
            <input
              id="publishers-page-alias-input"
              v-model="aliasDraft"
              type="text"
              class="prks-input"
              maxlength="200"
              enterkeyhint="done"
              :placeholder="t('aliases.newPlaceholder')"
              autocomplete="off"
              :aria-label="t('aliases.new')"
              :aria-invalid="aliasAddError() ? 'true' : undefined"
              :aria-describedby="aliasAddError() ? 'publishers-page-alias-add-error' : undefined"
              @keydown.enter="onAddEnter($event, 'alias-add', addAlias)"
            >
            <PrksButton
              id="publishers-page-alias-add-btn"
              icon="plus"
              :aria-label="actionBusy('alias-add') ? t('common.status.adding') : t('aliases.add')"
              variant="secondary"
              :busy="actionBusy('alias-add')"
              :disabled="actionBlocked('alias-add')"
              :busy-label="t('common.status.adding')"
              @click="addAlias"
            >
              {{ t('publishers.add') }}
            </PrksButton>
          </div>
          <PrksInlineMessage
            v-if="aliasAddError()"
            id="publishers-page-alias-add-error"
            tone="error"
            status
            data-publishers-alias-add-error
          >
            {{ aliasAddError() }}
          </PrksInlineMessage>
          <div class="tags-page-alias-records">
            <p class="modal-helper">{{ t('publishers.aliasHelp') }}</p>
            <ul id="publishers-page-alias-list" class="tags-page-alias-list">
              <li v-if="!aliasPublisher.aliases.length" class="tags-page-alias-list__none">{{ t('aliases.none') }}</li>
              <li v-for="alias in aliasPublisher.aliases" :key="alias" class="tags-page-alias-list__item">
                <span class="tags-page-alias-list__text">{{ alias }}</span>
                <PrksIconButton
                  variant="danger"
                  :class="{ 'tags-page-alias-remove--busy': actionBusy(`alias-remove:${alias}`) }"
                  :data-publisher-alias-remove="alias"
                  :label="t('aliases.removeAlias', { alias })"
                  :title="t('aliases.remove')"
                  :busy="actionBusy(`alias-remove:${alias}`)"
                  :busy-label="t('common.status.removing')"
                  :disabled="actionBlocked(`alias-remove:${alias}`)"
                  @click="removeAlias(alias)"
                >
                  <PrksIcon name="x" size="nav" />
                </PrksIconButton>
              </li>
            </ul>
            <PrksInlineMessage
              v-if="aliasRemoveError()"
              id="publishers-page-alias-remove-error"
              tone="error"
              status
              data-publishers-alias-remove-error
            >
              {{ aliasRemoveError() }}
            </PrksInlineMessage>
            <p v-if="deleteBlocked" id="publishers-page-delete-blocked" class="modal-helper">{{ deleteBlocked }}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.publishers-page-rename { display: flex; align-items: center; gap: var(--space-sm); }
.publishers-page-rename .prks-input { flex: 1; min-width: 0; }
</style>
