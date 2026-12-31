<script setup lang="ts">
import { t, type LiveText } from '../../i18n'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, shallowRef, useId, watch } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PinButton from '../pins/PinButton.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import type { EditStatus } from '../../components/edit-status'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { useFocusHold } from '../../components/focusHold'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { keyIs, nameFilterKey, nameMatches, spelledFirst } from '../name-filter'
import PrksField from '../../components/PrksField.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { safeHttpUrl } from '../work/panel-read'
import { playlistTitleText, playlistVideoSubtitle, workTitleText } from './format'
import { playlistIntentsKey, type PlaylistSaveResult, type PlaylistVideoChoice } from './intents'
import { usePlaylistPendingAction } from './pending-action'
import type { PlaylistDetailProjection } from './projection'
import type { PlaylistFieldDraft, PlaylistWorkItem } from './types'

const props = defineProps<{
  projection: PlaylistDetailProjection
}>()

const intents = inject(playlistIntentsKey)
const { actionBusy, actionBlocked, resetPending, withBusy } = usePlaylistPendingAction()
const rootEl = ref<HTMLElement | null>(null)
const draft = ref<PlaylistFieldDraft>({ title: '', description: '', original_url: '' })
const fieldBaseline = ref<PlaylistFieldDraft>({ title: '', description: '', original_url: '' })
const status = ref<EditStatus | null>(null)
const addQuery = ref('')
const addStatus = shallowRef<string | LiveText>('')
const addOpen = ref(false)
const choices = ref<PlaylistVideoChoice[]>([])
const catalogueUnavailable = ref(false)
const renaming = ref<Record<string, string>>({})
/**
 * The draft a pressed Save sends. That Save outlives the route and the form
 * (only Cancel abandons it), so leaving does not ask about it.
 */
const submitted = shallowRef<PlaylistFieldDraft | null>(null)

const playlist = computed(() => props.projection.playlist)
const moving = ref<{ id: string; position: number } | null>(null)
// The busy button is disabled and the rows move when the new order lands; both drop
// focus to the page. Restore it after each, unless focus went elsewhere.
let refocus: { id: string; order: string; direction?: -1 | 1 } | null = null
const itemOrder = computed(() => (playlist.value?.items ?? []).map((item) => item.id).join('\n'))
// Keep direct destinations to at most two rows of five on a narrow phone.
const directPositions = computed(() => (playlist.value?.items.length ?? 0) <= 10)
const editing = computed(() => props.projection.editing && !!playlist.value)
const originalHref = computed(() => safeHttpUrl(playlist.value?.originalUrl || ''))
const unavailable = computed(() => props.projection.availability === 'unavailable')
const notFound = computed(() => props.projection.availability === 'not-found' || !playlist.value)
const shown = computed<PlaylistFieldDraft>(() => ({
  title: playlist.value?.title || '',
  description: playlist.value?.description || '',
  original_url: playlist.value?.originalUrl || '',
}))

// A catalogue read can predate the latest add, so live membership filters it.
const justAdded = ref<ReadonlySet<string>>(new Set())
const availableChoices = computed(() => {
  const members = new Set(playlist.value?.items.map((item) => item.id) ?? [])
  return choices.value.filter((choice) => !members.has(choice.id) && !justAdded.value.has(choice.id))
})

const indexedChoices = computed(() => availableChoices.value.map(choice => ({
  choice, title: nameFilterKey(workTitleText(choice.title)), channel: nameFilterKey(choice.channel),
})))

const matchingChoices = computed(() => {
  const query = addQuery.value && nameFilterKey(addQuery.value)
  if (!query) return availableChoices.value.slice(0, 30)
  // Rank the entire catalogue before limiting the panel, retaining title order within each group.
  const exact: PlaylistVideoChoice[] = []
  const titles: PlaylistVideoChoice[] = []
  const details: PlaylistVideoChoice[] = []
  for (const { choice, title, channel } of indexedChoices.value) {
    if (keyIs(title, query)) exact.push(choice)
    else if (nameMatches(title, query)) titles.push(choice)
    else if (nameMatches(channel, query)) details.push(choice)
  }
  return [...spelledFirst(exact, addQuery.value, choice => workTitleText(choice.title)), ...titles, ...details].slice(0, 30)
})

const filteredChoices = computed(() => matchingChoices.value.map(choice => ({
  ...choice,
  subtitle: playlistVideoSubtitle(choice.channel, choice.publishedDate),
})))

function alertMessage(message: string, title: string): void {
  if (!message) return
  const alert = window.prksAlertMessage
  if (typeof alert === 'function') void alert(message, title)
}

function refusal(result: PlaylistSaveResult): EditStatus | null {
  return result.ok || !result.message ? null : { kind: result.kind ?? 'error', message: result.message }
}

function report(result: PlaylistSaveResult | void, title: string): void {
  if (!result || result.ok) return
  alertMessage(result.message, title)
}

function isRenaming(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(renaming.value, id)
}

function settleOffline(): void {
  const root = rootEl.value
  if (!root || typeof window.prksApplyPlaylistOfflineState !== 'function') return
  window.prksApplyPlaylistOfflineState(root)
}

onUpdated(settleOffline)

watch(
  () => `${playlist.value?.id || ''}:${props.projection.editing ? '1' : '0'}`,
  (key, previous) => {
    if (key === previous) return
    moving.value = null
    refocus = null
    intents?.invalidateEditSession()
    resetPending()
    submitted.value = null
    if (!props.projection.editing || !playlist.value) {
      renaming.value = {}
      return
    }
    const session = { ...shown.value }
    draft.value = { ...session }
    fieldBaseline.value = { ...session }
    intents?.pinEditBase(playlist.value.id, session)
    status.value = null
    addStatus.value = ''
    addQuery.value = ''
    addOpen.value = false
    renaming.value = {}
  },
  { immediate: true },
)

const filterId = useId()
const videoQuery = ref('')
const filterFocus = useFocusHold()
watch(() => props.projection.playlistId, () => { videoQuery.value = '' })

// Edits always address the complete ordered list, including its original positions.
const videoNeedle = computed(() => editing.value ? '' : nameFilterKey(videoQuery.value))
const visibleItems = computed(() => {
  const needle = videoNeedle.value
  const rows = (playlist.value?.items ?? []).map((item, index) => ({ item, index }))
  return needle ? rows.filter(({ item }) =>
    nameMatches(workTitleText(item.title), needle) || nameMatches(item.subtitle, needle),
  ) : rows
})

function openOnlyVideo(): void {
  if (!videoNeedle.value || visibleItems.value.length !== 1) return
  rootEl.value?.querySelector<HTMLElement>('[data-pl-nav]')?.click()
}

const FORM_FIELDS = ['title', 'description', 'original_url'] as const


function formChanged(): boolean {
  if (!editing.value) return false
  const differs = (other: PlaylistFieldDraft) => FORM_FIELDS.some((field) => draft.value[field] !== other[field])
  return differs(fieldBaseline.value) && !(submitted.value && !differs(submitted.value))
}

const releaseForm = intents?.trackForm({ changed: formChanged, save: () => void onSave() })
watch([draft, fieldBaseline, submitted, editing], () => intents?.formChanged(), { deep: true, flush: 'sync' })
onBeforeUnmount(() => releaseForm?.())

watch(
  () => playlist.value?.id || '',
  (id, previous) => {
    if (!previous || id === previous) return
    resetPending()
  },
)

function itemKey(ids: readonly string[]): string {
  return ids.join('\0')
}

let choiceToken = 0
async function refreshChoices(): Promise<void> {
  const token = ++choiceToken
  const current = playlist.value
  if (!props.projection.editing || !current || !intents) {
    choices.value = []
    catalogueUnavailable.value = false
    return
  }
  const playlistId = current.id
  const itemIds = current.items.map((item) => item.id)
  const loaded = await intents.loadAddableVideos(playlistId, itemIds)
  if (token !== choiceToken) return
  const live = playlist.value
  if (
    !props.projection.editing ||
    !live ||
    live.id !== playlistId ||
    itemKey(live.items.map((item) => item.id)) !== itemKey(itemIds)
  ) {
    return
  }
  if (loaded.status === 'stale') return
  if (loaded.status === 'unavailable') {
    choices.value = []
    catalogueUnavailable.value = true
    return
  }
  catalogueUnavailable.value = false
  choices.value = loaded.choices
}

watch(
  () => {
    const current = playlist.value
    if (!props.projection.editing || !current) return ''
    return `${current.id}|${current.items.map((item) => item.id).join(',')}`
  },
  () => {
    justAdded.value = new Set()
    void refreshChoices()
  },
  { immediate: true },
)

function onRuntimeState(state: string): void {
  if (state !== 'online' || !props.projection.editing) return
  void refreshChoices()
}

let stopConnectivity: (() => void) | null = null
onMounted(() => {
  const subscribe = window.prksOfflineRuntimeSubscribe
  if (typeof subscribe !== 'function') return
  stopConnectivity = subscribe(onRuntimeState)
})
onBeforeUnmount(() => {
  stopConnectivity?.()
  stopConnectivity = null
})

function viewIdentity(): { id: string; generation: number; editSession: number } | null {
  const id = playlist.value?.id
  if (!id) return null
  return {
    id,
    generation: props.projection.generation,
    editSession: intents?.editSession() ?? 0,
  }
}

function viewStill(identity: { id: string; generation: number; editSession: number } | null): boolean {
  if (!identity) return false
  return (
    playlist.value?.id === identity.id &&
    props.projection.generation === identity.generation &&
    (intents?.editSession() ?? 0) === identity.editSession
  )
}

function onCancel(): void {
  const id = playlist.value?.id
  if (!id) return
  status.value = null
  intents?.cancelEdit(id)
}

async function onSave(): Promise<void> {
  const current = playlist.value
  const identity = viewIdentity()
  if (!current || !identity) return
  if (!draft.value.title.trim()) {
    status.value = { kind: 'error', message: () => t('playlists.detail.titleRequired') }
    return
  }
  const draftSnapshot = { ...draft.value }
  const baselineSnapshot = { ...fieldBaseline.value }
  await withBusy('save', async () => {
    status.value = null
    submitted.value = draftSnapshot
    let result: PlaylistSaveResult | undefined
    try {
      result = await intents?.saveFields(current.id, draftSnapshot, baselineSnapshot)
    } finally {
      if (submitted.value === draftSnapshot) submitted.value = null
    }
    if (!viewStill(identity) || !result) return
    status.value = refusal(result)
  })
}

function videoAction(action: string, item: PlaylistWorkItem, index: number): string {
  return t('playlists.detail.videoAction', { action, position: index + 1, title: workTitleText(item.title) })
}

function videoProgress(id: string): string {
  if (actionBusy(`remove:${id}`)) return t('common.status.removing')
  if (actionBusy(`rename:${id}`)) return t('playlists.detail.renaming')
  if (actionBusy(reorderKey(id, -1)) || actionBusy(reorderKey(id, 1)) || actionBusy(`move:${id}`)) return t('playlists.detail.reordering')
  return ''
}

const progress = computed(() => {
  for (const item of playlist.value?.items ?? []) {
    const text = videoProgress(item.id)
    if (text) return text
  }
  return ''
})

function videoRow(id: string): HTMLElement | undefined {
  const rows = rootEl.value?.querySelectorAll<HTMLElement>('[data-playlist-video]')
  return Array.from(rows ?? []).find((row) => row.dataset.playlistVideo === id)
}

// A native button loses focus when disabled. Only follow the edit if this row owned
// focus and the user has not picked another control while the write was pending.
function rememberFocus(id: string) {
  const identity = viewIdentity()
  const held = videoRow(id)?.contains(document.activeElement)
  return async (target: string | undefined) => {
    if (!held) return
    await nextTick()
    if (!editing.value || !viewStill(identity) || !rootEl.value?.isConnected || document.activeElement !== document.body) return
    const row = target && videoRow(target)
    if (!row) {
      addSearch.value?.focus()
      return
    }
    row.querySelector<HTMLElement>('[data-pl-rename]:enabled, .prks-playlist-item__rename-input')?.focus()
  }
}

async function showPosition(id: string, index: number): Promise<void> {
  moving.value = { id, position: index + 1 }
  await nextTick()
  const input = rootEl.value?.querySelector<HTMLInputElement>('[data-pl-position]')
  if (input) {
    input.focus()
    input.select()
  } else {
    rootEl.value?.querySelector<HTMLButtonElement>('[data-pl-destination]:enabled')?.focus()
  }
}

function stepPosition(step: -1 | 1): void {
  if (!moving.value || !playlist.value) return
  const value = Number(moving.value.position)
  const limit = playlist.value.items.length
  moving.value.position = Math.max(1, Math.min(limit, Math.trunc(value) + step))
}

function itemButton(kind: 'move' | 'up' | 'down', id: string): HTMLButtonElement | undefined {
  const buttons = rootEl.value?.querySelectorAll<HTMLButtonElement>(`[data-pl-${kind}]`)
  return Array.from(buttons ?? []).find((el) => el.getAttribute(`data-pl-${kind}`) === id && !el.disabled)
}

function focusMoveButton(id: string): void {
  itemButton('move', id)?.focus()
}

function closePosition(): void {
  const id = moving.value?.id
  moving.value = null
  if (id) void nextTick(() => focusMoveButton(id))
}

async function onReorder(workId: string, direction?: -1 | 1, destination?: number): Promise<void> {
  const current = playlist.value
  const identity = viewIdentity()
  if (!current || !identity) return
  const next = current.items.map((item) => item.id)
  const index = next.indexOf(workId)
  const target = direction ? index + direction : (destination ?? Number(moving.value?.position)) - 1
  if (index < 0 || !Number.isInteger(target) || target < 0 || target >= next.length) return
  if (target === index) return closePosition()
  moving.value = null
  next.splice(index, 1)
  next.splice(target, 0, workId)
  const key = direction ? reorderKey(workId, direction) : `move:${workId}`
  refocus = { id: workId, order: next.join('\n'), direction }
  await withBusy(key, async () => {
    const result = await intents?.reorder(current.id, next)
    if (!viewStill(identity)) return
    report(result, 'Reorder')
  })
  await nextTick()
  focusMoved()
}

function focusMoved(): void {
  const pending = refocus
  if (!pending) return
  const { id, direction } = pending
  if (actionBusy(direction ? reorderKey(id, direction) : `move:${id}`)) return
  if (pending.order === itemOrder.value) refocus = null
  if (!editing.value || (document.activeElement && document.activeElement !== document.body)) return
  if (!direction) return focusMoveButton(id)
  ;(itemButton(direction < 0 ? 'up' : 'down', id) ?? itemButton(direction < 0 ? 'down' : 'up', id))?.focus()
}

watch(itemOrder, (order) => {
  const items = playlist.value?.items ?? []
  if (moving.value && (items.length <= 2 || !items.some((item) => item.id === moving.value?.id))) moving.value = null
  if (refocus && refocus.order !== order) refocus = null
  focusMoved()
}, { flush: 'post' })

function reorderKey(workId: string, direction: -1 | 1): string {
  return `reorder:${workId}:${direction < 0 ? 'up' : 'down'}`
}

async function onRemoveWork(workId: string): Promise<void> {
  const current = playlist.value
  const identity = viewIdentity()
  if (!current || !identity) return
  const index = current.items.findIndex((item) => item.id === workId)
  if (index < 0) return
  const restore = rememberFocus(workId)
  await withBusy(`remove:${workId}`, async () => {
    const result = await intents?.removeWork(current.id, workId)
    if (!viewStill(identity)) return
    report(result, 'Remove')
  })
  const items = playlist.value?.items ?? []
  const remaining = items.find((item) => item.id === workId) ?? items[Math.min(index, items.length - 1)]
  await restore(remaining?.id)
}

async function onAdd(workId: string): Promise<void> {
  const current = playlist.value
  const identity = viewIdentity()
  if (!current || !identity || !workId) return
  const results = rootEl.value?.querySelector('#prks-playlist-add-results')
  const fromResults = !!results?.contains(document.activeElement)
  await withBusy(`add:${workId}`, async () => {
    const result = await intents?.addWork(current.id, workId)
    if (!viewStill(identity) || !result) return
    if (!result.ok) addStatus.value = result.message
    else {
      addStatus.value = () => t('playlists.detail.added')
      justAdded.value = new Set([...justAdded.value, workId])
      addQuery.value = ''
      addOpen.value = false
    }
  })
  if (!fromResults || !viewStill(identity)) return
  await nextTick()
  const active = document.activeElement
  const inResults = !!results?.contains(active)
  // The busy button was disabled and a success hides the results, so focus would drop to the page.
  if ((!active || active === document.body) || (inResults && !addOpen.value)) addSearch.value?.focus()
}

async function onBeginRename(item: PlaylistWorkItem): Promise<void> {
  const current = playlist.value
  if (!current) return
  renaming.value = { ...renaming.value, [item.id]: item.title }
  intents?.beginRename(current.id, item.id)
  await nextTick()
  const input = rootEl.value?.querySelector<HTMLInputElement>(`#prks-pl-rename-input-${item.id}`)
  if (!input) return
  input.focus()
  const value = String(input.value || '')
  try {
    input.setSelectionRange(value.length, value.length)
  } catch {
    /* selection is optional */
  }
}

function onCancelRename(workId: string): void {
  const current = playlist.value
  if (!current || actionBusy(`rename:${workId}`)) return
  const restore = rememberFocus(workId)
  const next = { ...renaming.value }
  delete next[workId]
  renaming.value = next
  intents?.cancelRename(current.id, workId)
  void restore(workId)
}

async function onSaveRename(workId: string): Promise<void> {
  const current = playlist.value
  const identity = viewIdentity()
  if (!current || !identity) return
  const restore = rememberFocus(workId)
  const title = renaming.value[workId] || ''
  await withBusy(`rename:${workId}`, async () => {
    const result = await intents?.saveWorkTitle(current.id, workId, title)
    if (!viewStill(identity) || !result) return
    if (!result.ok) {
      alertMessage(result.message, result.reason === 'unavailable' ? t('playlists.error.renameUnavailableTitle') : t('common.dialogTitle.error'))
      return
    }
    const next = { ...renaming.value }
    delete next[workId]
    renaming.value = next
  })
  await restore(workId)
}

function renameKey(event: KeyboardEvent, id: string): void {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Escape') onCancelRename(id)
  else if (!event.repeat) void onSaveRename(id)
}

function onDelete(): void {
  const current = playlist.value
  if (!current) return
  void withBusy('delete', async () => {
    await intents?.remove(current.id, current)
  })
}

function openAddResults(): void {
  addOpen.value = true
  // Tag-panel results stay collapsed until `is-open`. The class binding owns
  // that flag; the shared helper then scrolls the field into view.
  void nextTick(() => {
    if (!addOpen.value) return
    const root = rootEl.value
    if (!root) return
    const input = root.querySelector<HTMLInputElement>('#prks-playlist-add-search')
    const results = root.querySelector<HTMLElement>('#prks-playlist-add-results')
    if (!input || !results) return
    const show = window.prksShowInlineComboboxResults
    if (typeof show === 'function') show(input, results)
  })
}

function onAddFocus(): void {
  openAddResults()
  void refreshChoices()
}

const addSearch = ref<HTMLInputElement | null>(null)

function clearAddSearch(): void {
  if (addSearch.value?.disabled) return
  addQuery.value = ''
  addSearch.value?.focus()
  openAddResults()
}

function onAddKeys(event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented || !(event.currentTarget instanceof HTMLElement)) return
  const input = addSearch.value
  if (!input || input.disabled) return
  if (event.key === 'Escape' && addOpen.value) {
    event.preventDefault()
    event.stopPropagation()
    input.focus()
    addOpen.value = false
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  if (event.target === input && event.key === 'ArrowDown' && !addOpen.value) {
    event.preventDefault()
    openAddResults()
    return
  }
  if (!addOpen.value) return
  const targets = [input, ...event.currentTarget.querySelectorAll<HTMLButtonElement>('.prks-playlist-add-result button:enabled')]
  const index = targets.findIndex(target => target === event.target)
  if (index < 0) return
  const next = targets[index + (event.key === 'ArrowDown' ? 1 : -1)]
  if (!next) return
  event.preventDefault()
  next.focus()
}

function onAddInput(): void {
  openAddResults()
}

function activateRouteLink(event: KeyboardEvent): void {
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.click()
}

function onAddFocusOut(event: FocusEvent): void {
  if (event.currentTarget instanceof HTMLElement && event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)) return
  addOpen.value = false
}
</script>

<style scoped>
.playlist-filter {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-sm);
  margin-block: var(--space-sm);
}
.playlist-filter .prks-name-filter {
  flex: 1 1 11rem;
  max-width: 28rem;
  min-width: 0;
}
.playlist-filter .prks-scope-line {
  margin: 0;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .playlist-filter :deep(input) {
    min-height: 44px;
    font-size: max(1rem, 16px);
  }
  .playlist-filter :deep(button) {
    width: 44px;
    height: 44px;
  }
}
</style>

<template>
  <div ref="rootEl" data-prks-playlist-detail-view v-on="filterFocus.section">
    <PrksPageState v-if="unavailable" kind="unsaved" :reason="t('playlists.detail.unavailable')" />
    <PrksPageState
      v-else-if="notFound || !playlist"
      kind="missing"
      :reason="t('playlists.detail.notFound')"
      record="playlist"
      :list="{ label: t('routes.playlists.title'), href: '#/playlists' }"
    />
    <div
      v-else
      class="prks-playlist-detail"
      :class="{ 'prks-playlist-detail--editing': editing }"
    >
      <div class="prks-page-header page-header prks-playlist-detail__header">
        <a class="route-sidebar__link" href="#/playlists">{{ t('playlists.detail.all') }}</a>
        <div class="prks-pin-title">
          <h1 class="prks-page-title">{{ playlistTitleText(playlist.title) }}</h1>
          <PinButton type="playlist" :id="playlist.id" :title="playlistTitleText(playlist.title)" />
        </div>
        <div class="page-header__actions">
          <PrksButton
            id="prks-playlist-toggle-edit"
            :icon="editing ? 'check' : 'pencil'"
            :aria-expanded="editing"
            :disabled="actionBlocked('save')"
            @click="intents?.toggleEdit(playlist.id)"
          >
            {{ editing ? t('common.action.done') : t('common.action.edit') }}
          </PrksButton>
          <PrksButton
            icon="trash"
            :compact-label="t('playlists.detail.delete')"
            id="prks-playlist-delete-btn"
            variant="quiet-danger"
            class="prks-page-action--destructive"
            :data-playlist-id="playlist.id"
            :busy="actionBusy('delete')"
            :disabled="actionBlocked('delete')"
            :busy-label="t('common.status.deleting')"
            @click="onDelete"
          />
        </div>
      </div>
      <p v-if="!editing && playlist.description" class="meta-row prks-playlist-detail__desc">{{ playlist.description }}</p>
      <p v-if="!editing && playlist.originalUrl" class="meta-row prks-playlist-detail__desc" data-prks-role="playlist-original-url">
        <strong>{{ t('playlists.detail.originalUrl') }}:</strong>&#32;<a
          v-if="originalHref"
          :href="originalHref"
          target="_blank"
          rel="noopener noreferrer"
        >{{ playlist.originalUrl }}</a><template v-else>{{ playlist.originalUrl }}</template>
      </p>
      <div
        v-if="!editing && playlist.items.length && (playlist.items.length > 2 || videoQuery || filterFocus.held.value)"
        class="playlist-filter"
      >
        <PrksNameFilter
          v-on="filterFocus.filter"
          v-model="videoQuery"
          :input-id="filterId"
          :label="t('playlists.detail.search')"
          :placeholder="t('playlists.detail.search')"
          :maxlength="300"
          @submit="openOnlyVideo"
        />
        <PrksScopeLine :shown="visibleItems.length" :total="playlist.items.length" :filter="videoNeedle" />
      </div>
      <div v-if="editing" class="doc-meta-card form-pane doc-meta-card--editing prks-playlist-detail__editor">
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.title')" for-id="prks-playlist-edit-title">
        <input
          id="prks-playlist-edit-title"
          v-model="draft.title"
          type="text"
          :readonly="actionBusy('save')"
          autocomplete="off"
         :aria-labelledby="labelledBy" :aria-describedby="describedBy">
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('playlists.detail.description')" for-id="prks-playlist-edit-desc">
        <textarea id="prks-playlist-edit-desc" v-model="draft.description" class="textarea-sm" :readonly="actionBusy('save')" :aria-labelledby="labelledBy" :aria-describedby="describedBy"></textarea>
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('playlists.detail.originalUrl')" for-id="prks-playlist-edit-original-url">
        <input
          id="prks-playlist-edit-original-url"
          v-model="draft.original_url"
          type="url"
          :readonly="actionBusy('save')"
          :placeholder="t('playlists.detail.urlPlaceholder')"
          autocomplete="off"
         :aria-labelledby="labelledBy" :aria-describedby="describedBy">
        </PrksField>
        <div class="prks-form-actions prks-form-actions--split form-actions">
          <PrksButton icon="x" id="prks-playlist-edit-cancel" @click="onCancel">
            {{ t('common.action.cancel') }}
          </PrksButton>
          <PrksButton
            icon="check"
            id="prks-playlist-edit-save"
            variant="primary"
            :busy="actionBusy('save')"
            :disabled="actionBlocked('save')"
            :busy-label="t('common.status.saving')"
            @click="onSave"
          >
            {{ t('common.action.save') }}
          </PrksButton>
        </div>
        <PrksEditStatus id="prks-playlist-edit-status" :status="status" />
      </div>
      <div v-if="editing" class="doc-meta-card prks-playlist-detail__add">
        <h2>{{ t('playlists.detail.addVideo') }}</h2>
        <div class="tag-add-shell combobox-container tag-add-shell--flush" @focusout="onAddFocusOut" @keydown="onAddKeys">
          <div class="tag-add-shell__field">
            <span class="tag-add-shell__icon"><PrksIcon name="search" size="sm" /></span>
            <input
              ref="addSearch"
              id="prks-playlist-add-search"
              v-model="addQuery"
              type="text"
              class="tag-add-shell__input"
              :placeholder="t('playlists.detail.search')"
              maxlength="300"
              autocomplete="off"
              :aria-label="t('playlists.detail.searchLabel')"
              @focus="onAddFocus"
              @input="onAddInput"
              @click="!addOpen && openAddResults()"
            >
            <PrksIconButton
              v-if="addQuery"
              id="prks-playlist-add-clear"
              variant="ghost"
              :label="t('common.clearSearch')"
              :title="t('common.clearSearch')"
              @mousedown.prevent
              @click="clearAddSearch"
            >
              <PrksIcon name="x" size="sm" />
            </PrksIconButton>
          </div>
          <div
            id="prks-playlist-add-results"
            class="combobox-results combobox-results--tag-panel"
            :class="{ hidden: !addOpen, 'is-open': addOpen }"
          >
            <div v-if="catalogueUnavailable" class="result-item no-results">
              {{ t('playlists.detail.videosUnavailable') }}
            </div>
            <div v-else-if="!filteredChoices.length" class="result-item no-results">{{ t('playlists.detail.noVideos') }}</div>
            <div
              v-for="choice in filteredChoices"
              :key="choice.id"
              class="result-item prks-playlist-add-result"
            >
              <div class="prks-playlist-add-result__label">
                {{ workTitleText(choice.title) }}
                <div v-if="choice.subtitle" class="meta-row">{{ choice.subtitle }}</div>
              </div>
              <PrksButton
                icon="plus"
                :compact-label="t('playlists.detail.add')"
                :aria-label="actionBusy(`add:${choice.id}`) ? t('common.status.adding') : choice.subtitle ? t('playlists.detail.addNamedDetails', { title: workTitleText(choice.title), details: choice.subtitle }) : t('playlists.detail.addNamed', { title: workTitleText(choice.title) })"
                :busy="actionBusy(`add:${choice.id}`)"
                :disabled="actionBlocked(`add:${choice.id}`)"
                :busy-label="t('common.status.adding')"
                @mousedown.prevent
                @click="onAdd(choice.id)"
              />
            </div>
          </div>
        </div>
        <p id="prks-playlist-add-status" class="meta-row meta-row--spaced" aria-live="polite">{{ typeof addStatus === 'function' ? addStatus() : addStatus }}</p>
      </div>
      <div class="list-view prks-playlist-detail__list">
        <p class="prks-sr-only" role="status">{{ editing ? progress : '' }}</p>
        <p v-if="playlist.items.length && !visibleItems.length" class="meta-row prks-playlist-detail__empty">{{ t('playlists.detail.noVideos') }}</p>
        <template v-else-if="playlist.items.length">
          <div
            v-for="{ item, index } in visibleItems"
            :key="item.id"
            class="prks-playlist-item"
            :data-playlist-video="item.id"
          >
            <div class="prks-playlist-item__row">
              <span class="prks-playlist-item__number">{{ index + 1 }}</span>
              <div
                v-if="editing && isRenaming(item.id)"
                class="prks-playlist-item__body prks-playlist-item__body--rename"
              >
                <input
                  :id="`prks-pl-rename-input-${item.id}`"
                  v-model="renaming[item.id]"
                  type="text"
                  :readonly="actionBusy(`rename:${item.id}`)"
                  class="prks-playlist-item__rename-input"
                  enterkeyhint="done"
                  autocomplete="off"
                  :aria-label="videoAction(t('playlists.detail.videoTitle'), item, index)"
                  @keydown="renameKey($event, item.id)"
                >
                <div class="meta-row">{{ item.subtitle }}</div>
              </div>
              <div v-else-if="editing" class="prks-playlist-item__body">
                <div class="card-title prks-playlist-item__title">{{ workTitleText(item.title) }}</div>
                <div class="meta-row">{{ item.subtitle }}</div>
              </div>
              <div
                v-else
                class="prks-playlist-item__body prks-playlist-item__body--link"
                role="link"
                tabindex="0"
                :data-pl-nav="item.id"
                :data-prks-route="`#/works/${encodeURIComponent(item.id)}`"
                @keydown.enter.prevent="activateRouteLink"
              >
                <div class="card-title prks-playlist-item__title">{{ workTitleText(item.title) }}</div>
                <div class="meta-row">{{ item.subtitle }}</div>
              </div>
              <div v-if="editing" class="prks-playlist-item__actions">
                <PrksButton
                  v-if="!isRenaming(item.id)"
                  size="sm"
                  :data-pl-up="item.id"
                  :busy="actionBusy(reorderKey(item.id, -1))"
                  :disabled="index === 0 || actionBlocked(reorderKey(item.id, -1))"
                  :title="t('playlists.detail.moveUp')"
                  :aria-label="videoAction(actionBusy(reorderKey(item.id, -1)) ? t('playlists.detail.reordering') : t('playlists.detail.moveUp'), item, index)"
                  @click="onReorder(item.id, -1)"
                >
                  <PrksIcon :name="actionBusy(reorderKey(item.id, -1)) ? 'clock' : 'arrowUp'" size="nav" />
                </PrksButton>
                <PrksButton
                  v-if="!isRenaming(item.id)"
                  size="sm"
                  :data-pl-down="item.id"
                  :busy="actionBusy(reorderKey(item.id, 1))"
                  :disabled="index === playlist.items.length - 1 || actionBlocked(reorderKey(item.id, 1))"
                  :title="t('playlists.detail.moveDown')"
                  :aria-label="videoAction(actionBusy(reorderKey(item.id, 1)) ? t('playlists.detail.reordering') : t('playlists.detail.moveDown'), item, index)"
                  @click="onReorder(item.id, 1)"
                >
                  <PrksIcon :name="actionBusy(reorderKey(item.id, 1)) ? 'clock' : 'arrowDown'" size="nav" />
                </PrksButton>
                <PrksButton
                  v-if="playlist.items.length > 2 && !isRenaming(item.id)"
                  size="sm"
                  icon="list-ordered"
                  :data-pl-move="item.id"
                  :busy="actionBusy(`move:${item.id}`)"
                  :disabled="actionBlocked(`move:${item.id}`)"
                  :busy-label="t('playlists.detail.reordering')"
                  :compact-label="t('playlists.detail.moveTo')"
                  :aria-label="videoAction(t('playlists.detail.moveTo'), item, index)"
                  :aria-expanded="moving?.id === item.id"
                  @click="moving?.id === item.id ? closePosition() : showPosition(item.id, index)"
                />
                <template v-if="isRenaming(item.id)">
                  <PrksButton
                    size="sm"
                    variant="primary"
                    :data-pl-rename-save="item.id"
                    :busy="actionBusy(`rename:${item.id}`)"
                    :disabled="actionBlocked(`rename:${item.id}`)"
                    :title="t('playlists.detail.saveTitle')"
                    :aria-label="videoAction(actionBusy(`rename:${item.id}`) ? t('playlists.detail.renaming') : t('playlists.detail.saveTitle'), item, index)"
                    @click="onSaveRename(item.id)"
                  >
                    <PrksIcon :name="actionBusy(`rename:${item.id}`) ? 'clock' : 'check'" size="nav" />
                  </PrksButton>
                  <button
                    type="button"
                    class="prks-btn prks-btn--secondary prks-btn--sm"
                    :data-pl-rename-cancel="item.id"
                    :disabled="actionBusy(`rename:${item.id}`)"
                    :title="t('playlists.detail.cancelRename')"
                    :aria-label="videoAction(t('playlists.detail.cancelRename'), item, index)"
                    @click="onCancelRename(item.id)"
                  >
                    <PrksIcon name="x" size="nav" />
                  </button>
                </template>
                <button
                  v-else
                  type="button"
                  class="prks-btn prks-btn--secondary prks-btn--sm"
                  :data-pl-rename="item.id"
                  :disabled="actionBlocked(`rename:${item.id}`)"
                  :title="t('playlists.detail.renameTitle')"
                  :aria-label="videoAction(t('playlists.detail.renameTitle'), item, index)"
                  @click="onBeginRename(item)"
                >
                  <PrksIcon name="pencil" size="nav" />
                </button>
                <PrksButton
                  v-if="!isRenaming(item.id)"
                  size="sm"
                  variant="quiet-danger"
                  :data-pl-remove="item.id"
                  :busy="actionBusy(`remove:${item.id}`)"
                  :disabled="actionBlocked(`remove:${item.id}`)"
                  :title="t('playlists.detail.removeItem')"
                  :aria-label="videoAction(actionBusy(`remove:${item.id}`) ? t('common.status.removing') : t('playlists.detail.removeItem'), item, index)"
                  @click="onRemoveWork(item.id)"
                >
                  <PrksIcon :name="actionBusy(`remove:${item.id}`) ? 'clock' : 'list-minus'" size="nav" />
                </PrksButton>
              </div>
              <div v-if="editing && videoProgress(item.id)" class="prks-playlist-item__progress meta-row" aria-hidden="true">
                {{ videoProgress(item.id) }}
              </div>
            </div>
            <form
              v-if="editing && moving && moving.id === item.id && playlist.items.length > 2"
              class="playlist-position"
              @submit.prevent="onReorder(item.id)"
              @keydown.esc.stop.prevent="closePosition"
            >
              <div class="playlist-position__heading">
                <span>{{ t('playlists.detail.moveTo') }}</span>
                <PrksButton variant="ghost" icon="x" :compact-label="t('common.action.cancel')" @click="closePosition" />
              </div>
              <div v-if="directPositions" class="playlist-position__choices" role="group" :aria-label="t('playlists.detail.moveTo')">
                <PrksButton
                  v-for="position in playlist.items.length"
                  :key="position"
                  :data-pl-destination="position"
                  :aria-current="position === index + 1 ? 'step' : undefined"
                  :disabled="position === index + 1 || actionBlocked('position')"
                  @click="onReorder(item.id, undefined, position)"
                >{{ position }}</PrksButton>
              </div>
              <div v-else class="playlist-position__stepper">
                <PrksButton icon="minus" :compact-label="t('playlists.detail.earlierPosition')" :disabled="moving.position <= 1" @click="stepPosition(-1)" />
                <input
                  v-model.number="moving.position"
                  data-pl-position
                  class="prks-input"
                  type="number"
                  inputmode="numeric"
                  :aria-label="t('playlists.detail.moveTo')"
                  min="1"
                  :max="playlist.items.length"
                  required
                >
                <PrksButton icon="plus" :compact-label="t('playlists.detail.laterPosition')" :disabled="moving.position >= playlist.items.length" @click="stepPosition(1)" />
                <PrksButton type="submit" icon="check" variant="primary" :disabled="actionBlocked('position')">{{ t('playlists.detail.move') }}</PrksButton>
              </div>
            </form>
          </div>
        </template>
        <p v-else class="meta-row prks-playlist-detail__empty">{{ t('playlists.detail.empty') }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.playlist-position {
  max-width: 21rem;
  padding-block: var(--space-xs) var(--space-sm);
}
.playlist-position__heading, .playlist-position__choices, .playlist-position__stepper {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
}
.playlist-position__heading {
  justify-content: space-between;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.playlist-position__choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(44px, 1fr));
  max-width: calc(220px + 4 * var(--space-xs));
}
.playlist-position__choices .prks-btn[aria-current] {
  background: var(--surface-selected);
  color: var(--text-secondary);
  opacity: 1;
}
.playlist-position__stepper .prks-input {
  width: 5rem;
  text-align: center;
  appearance: textfield;
  font-size: 1rem;
}
.playlist-position__stepper input::-webkit-inner-spin-button,
.playlist-position__stepper input::-webkit-outer-spin-button {
  appearance: none;
  margin: 0;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .playlist-position :is(.prks-input, .prks-btn) {
    min-width: 44px;
    min-height: 44px;
  }
}
.playlist-position__choices .prks-btn { padding-inline: var(--space-xs); }
</style>
