<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import I18nText from '../../i18n/I18nText'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { registerPublishersAliasCloser } from './closers'
import type { PublishersIntents } from './intents'
import type { PublisherRow } from './projection'
import { usePublishersCatalog } from './usePublishersCatalog'

const props = defineProps<{
  intents: PublishersIntents
}>()

const { rows, loaded, loading, loadError, refreshError, retry } = usePublishersCatalog()

const { actionBusy, actionBlocked, withBusy } = usePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const draftName = ref('')
const aliasPublisherId = ref<string | null>(null)
const aliasDraft = ref('')
const aliasTrigger = ref<HTMLElement | null>(null)
const createError = shallowRef<LiveText>(NO_TEXT)
const aliasAddError = shallowRef<LiveText>(NO_TEXT)
const aliasRemoveError = shallowRef<LiveText>(NO_TEXT)
const aliasDeleteError = shallowRef<LiveText>(NO_TEXT)
// Open and close each start a new alias editing session. A late write applies
// only to the session that submitted it.
let aliasSession = 0
const aliasPublisher = computed(() => rows.value.find((row) => row.id === aliasPublisherId.value) ?? null)
const plusIcon = computed(() => window.prksTagPlusIconHtml?.() ?? '')
const buildingIcon = computed(() => window.prksIcon?.('building-2', { size: 'sm' }) ?? '')

let unregisterAlias: (() => void) | null = null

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
  advanceAliasSession()
  const trigger = aliasTrigger.value
  const publisherId = aliasPublisherId.value
  aliasPublisherId.value = null
  aliasDraft.value = ''
  aliasTrigger.value = null
  void nextTick(() => restoreFocus(trigger, publisherId ? aliasEditButton(publisherId) : null))
}

function openAlias(row: PublisherRow, event: MouseEvent): void {
  advanceAliasSession()
  aliasTrigger.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  aliasDraft.value = ''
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
  aliasAddError.value = NO_TEXT
  aliasRemoveError.value = NO_TEXT
  aliasDeleteError.value = NO_TEXT
}

/** Enter is equivalent to the field's Add button, except during IME composition. */
function onAddEnter(event: KeyboardEvent, action: 'create' | 'alias-add', run: () => void): void {
  if (event.isComposing) return
  event.preventDefault()
  if (!actionBlocked(action)) run()
}

function createPublisher(): void {
  const name = draftName.value
  void withBusy('create', async () => {
    const outcome = await props.intents.create(name)
    if (outcome.status === 'error') createError.value = outcome.message
    else if (outcome.status === 'success') {
      createError.value = NO_TEXT
      if (draftName.value === name) draftName.value = ''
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

// Rows arrive after mount; their row icons are placeholders until refreshed.
watch(rows, () => window.prksRefreshIcons?.(rootEl.value), { flush: 'post' })

// A publisher deleted here or in another pane closes its alias dialog.
watch(rows, (next) => {
  const id = aliasPublisherId.value
  if (id && !next.some((row) => row.id === id)) closeAlias()
})

onMounted(() => {
  window.prksRefreshIcons?.(rootEl.value)
  unregisterAlias = registerPublishersAliasCloser(closeAlias)
})

onUnmounted(() => {
  unregisterAlias?.()
  unregisterAlias = null
})
</script>

<template>
  <div ref="rootEl" class="tags-page publishers-page" data-prks-publishers-page>
    <div class="prks-page-header page-header tags-page__header publishers-page__header">
      <div class="publishers-page__header-lede">
        <h2 class="prks-page-title">{{ t('publishers.title') }}</h2>
        <I18nText tag="p" class="tags-page__sub publishers-page__sub" keypath="publishers.intro">
          <template #aliases><strong>{{ t('aliases.aliases') }}</strong></template>
        </I18nText>
      </div>
      <div class="publishers-page__add">
        <label class="search-advanced__label" for="publishers-page-new-name">{{ t('publishers.newLabel') }}</label>
        <div class="publishers-page__add-row">
          <div class="tag-add-shell combobox-container publishers-page__add-shell">
            <div class="tag-add-shell__field">
              <span class="work-html-slot" v-html="plusIcon"></span>
              <input
                id="publishers-page-new-name"
                v-model="draftName"
                type="text"
                class="tag-add-shell__input"
                maxlength="200"
                :placeholder="t('publishers.newPlaceholder')"
                autocomplete="off"
                :aria-label="t('publishers.newName')"
                :aria-invalid="createError() ? 'true' : undefined"
                :aria-describedby="createError() ? 'publishers-page-create-error' : undefined"
                @keydown.enter="onAddEnter($event, 'create', createPublisher)"
              >
            </div>
          </div>
          <PrksButton
            id="publishers-page-add-btn"
            class="tags-page-alias-add__submit"
            variant="secondary"
            size="sm"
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
    </div>
    <PrksInlineMessage v-if="refreshError" tone="error" status data-publishers-refresh-error>
      {{ refreshError }}
    </PrksInlineMessage>
    <PrksState v-if="loading" kind="loading" :message="t('publishers.loading')" data-publishers-loading />
    <PrksState v-else-if="loadError" kind="error" :message="loadError" data-publishers-load-error>
      <PrksButton variant="secondary" size="sm" @click="retry">{{ t('publishers.tryAgain') }}</PrksButton>
    </PrksState>
    <div v-if="loaded" id="publishers-page-cloud" class="list-view publishers-page__list">
      <p v-if="!rows.length" class="tags-page__empty publishers-page__empty">
        {{ t('publishers.empty') }}
      </p>
      <div
        v-for="row in rows"
        :key="row.id"
        class="project-card publishers-page__list-item"
      >
        <div
          class="publishers-page__list-main"
          role="button"
          tabindex="0"
          :data-prks-route="row.searchHash"
          data-prks-middleclick-nav="1"
          :data-publisher-nav="row.encodedName"
          :aria-label="t('publishers.viewFiles', { name: row.name })"
          @keydown="onRowKeydown(row, $event)"
        >
          <span class="publishers-page__badge">
            <span class="work-html-slot" v-html="buildingIcon"></span>
            <span>{{ row.name }}</span>
          </span>
          <p class="meta-row publishers-page__list-stats">{{ row.stats }}</p>
        </div>
        <div class="publishers-page__list-actions">
          <PrksButton
            size="sm"
            class="publishers-page__alias-btn"
            :data-publisher-alias-edit="row.id"
            :title="t('aliases.aliases')"
            :aria-label="t('aliases.editFor', { name: row.name })"
            @click.stop="openAlias(row, $event)"
          >
            ⋯<span>{{ t('aliases.aliases') }}</span>
          </PrksButton>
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
          <h3 id="publishers-page-alias-heading">{{ t('publishers.aliasTitle') }}</h3>
          <PrksIconButton
            id="publishers-page-alias-modal-close"
            class="close-btn"
            :label="t('common.action.close')"
            @click="closeAlias"
          >
            ×
          </PrksIconButton>
        </div>
        <div class="modal-body tags-page-alias-modal__body">
          <p class="modal-helper">{{ t('publishers.aliasHelp') }}</p>
          <I18nText tag="p" class="tags-page-alias-panel__for" keypath="aliases.canonical">
            <template #name><strong id="publishers-page-alias-canonical">{{ aliasPublisher.name }}</strong></template>
          </I18nText>
          <ul id="publishers-page-alias-list" class="tags-page-alias-list">
            <li v-if="!aliasPublisher.aliases.length" class="tags-page-alias-list__none">{{ t('aliases.none') }}</li>
            <li v-for="alias in aliasPublisher.aliases" :key="alias" class="tags-page-alias-list__item">
              <span class="tags-page-alias-list__text">{{ alias }}</span>
              <button
                type="button"
                class="tags-page-alias-remove"
                :class="{ 'tags-page-alias-remove--busy': actionBusy(`alias-remove:${alias}`) }"
                :data-publisher-alias-remove="alias"
                :aria-label="actionBusy(`alias-remove:${alias}`) ? t('common.status.removing') : t('aliases.remove')"
                :aria-busy="actionBusy(`alias-remove:${alias}`) ? 'true' : undefined"
                :disabled="actionBlocked(`alias-remove:${alias}`) || actionBusy(`alias-remove:${alias}`)"
                @click="removeAlias(alias)"
              >
                <template v-if="actionBusy(`alias-remove:${alias}`)">{{ t('common.status.removing') }}</template>
                <template v-else>×</template>
              </button>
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
          <div class="tags-page-alias-add">
            <input
              id="publishers-page-alias-input"
              v-model="aliasDraft"
              type="text"
              class="tags-page-alias-input"
              maxlength="200"
              :placeholder="t('aliases.newPlaceholder')"
              autocomplete="off"
              :aria-label="t('aliases.new')"
              :aria-invalid="aliasAddError() ? 'true' : undefined"
              :aria-describedby="aliasAddError() ? 'publishers-page-alias-add-error' : undefined"
              @keydown.enter="onAddEnter($event, 'alias-add', addAlias)"
            >
            <PrksButton
              id="publishers-page-alias-add-btn"
              class="tags-page-alias-add__submit"
              variant="secondary"
              size="sm"
              :busy="actionBusy('alias-add')"
              :disabled="actionBlocked('alias-add')"
              :busy-label="t('common.status.adding')"
              @click="addAlias"
            >
              {{ t('aliases.add') }}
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
          <div class="tags-page-alias-delete">
            <PrksButton
              id="publishers-page-delete-btn"
              variant="danger"
              :busy="actionBusy('delete')"
              :disabled="actionBlocked('delete')"
              :busy-label="t('common.status.deleting')"
              @click="removePublisher"
            >
              {{ t('publishers.deletePublisher') }}
            </PrksButton>
            <PrksInlineMessage
              v-if="aliasDeleteError()"
              id="publishers-page-delete-error"
              tone="error"
              status
              data-publishers-delete-error
            >
              {{ aliasDeleteError() }}
            </PrksInlineMessage>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
