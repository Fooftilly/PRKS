<script setup lang="ts">
/** The body of the Link records window: search, choose records with their boxes, link them all. */
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { t } from '../../i18n'
import { captureDialogBaseline, isDialogOpen, useDialogLifecycle } from '../../modal/dialogs'
import { LINK_RECORDS_MODAL, linkRequest } from './link-records'
import { itemKey, matchingItems, type PickerItem } from './picker'

const PAGE = 40
const SEARCH_ID = 'link-records-search'

interface OpenWork {
  readonly work: PickerItem
  readonly items: readonly PickerItem[]
  readonly state: 'loading' | 'failed' | 'ready'
  readonly unread: boolean
}

const root = ref<HTMLElement | null>(null)
const term = ref('')
const limit = ref(PAGE)
const chosen = shallowRef<ReadonlyMap<string, PickerItem>>(new Map())
const showsChosen = ref(false)
/** The file whose Passages are listed, and the search that comes back after it. */
const inside = shallowRef<OpenWork | null>(null)
let termBefore = ''
const linking = ref(false)
const failures = shallowRef<readonly { key: string; text: string }[]>([])

const linked = computed(() => linkRequest.value?.linked() ?? new Set<string>())
const listed = computed(() => {
  if (showsChosen.value) return [...chosen.value.values()]
  return matchingItems(inside.value ? inside.value.items : linkRequest.value?.items ?? [], term.value)
})
const shown = computed(() => listed.value.slice(0, limit.value))
/** What Enter takes in the search. */
const active = computed(() => (term.value.trim() ? shown.value.find((item) => !linked.value.has(itemKey(item))) : undefined))
const status = computed(() => {
  if (inside.value?.state === 'loading') return t('common.status.loading')
  if (inside.value?.state === 'failed' || listed.value.length) return ''
  if (term.value.trim()) return t('common.noResults')
  return t(inside.value ? 'projects.link.noPassages' : 'projects.noChoices')
})

const field = () => root.value?.querySelector<HTMLInputElement>('#' + SEARCH_ID)
const boxes = () => [...root.value?.querySelectorAll<HTMLInputElement>('.link-row input:not(:disabled)') ?? []]
const has = (item: PickerItem) => chosen.value.has(itemKey(item))
const isLinked = (item: PickerItem) => linked.value.has(itemKey(item))
const detail = (item: PickerItem) => (showsChosen.value && item.passage ? item.passage.work_title : item.detail)

watch(term, () => { limit.value = PAGE })
// Only the choice is work that a close loses, not the search.
watch([term, inside, showsChosen, chosen, shown], () => {
  if (!chosen.value.size && isDialogOpen(LINK_RECORDS_MODAL)) captureDialogBaseline(LINK_RECORDS_MODAL)
}, { flush: 'post' })

function toggle(item: PickerItem): void {
  if (linking.value || isLinked(item)) return
  const key = itemKey(item)
  const next = new Map(chosen.value)
  if (!next.delete(key)) next.set(key, item)
  chosen.value = next
  if (!next.size && showsChosen.value) showChosen(false)
}

function showChosen(on: boolean): void {
  showsChosen.value = on
  void nextTick(() => (on ? boxes()[0] : field())?.focus())
}

async function openPassages(work: PickerItem): Promise<void> {
  const request = linkRequest.value
  if (!request) return
  if (!inside.value) {
    termBefore = term.value
    term.value = ''
  }
  const own: OpenWork = { work, items: [], state: 'loading', unread: false }
  inside.value = own
  void nextTick(() => field()?.focus())
  let read: OpenWork
  try {
    read = { ...own, ...await request.passages(work), state: 'ready' }
  } catch {
    read = { ...own, state: 'failed' }
  }
  if (inside.value === own) inside.value = read
}

function leavePassages(): void {
  const work = inside.value?.work
  inside.value = null
  term.value = termBefore
  void nextTick(() => {
    const row = work && root.value?.querySelector<HTMLElement>(`[data-key="${CSS.escape(itemKey(work))}"] .link-row__passages`)
    ;(row || field())?.focus()
  })
}

async function link(items: readonly PickerItem[]): Promise<void> {
  const request = linkRequest.value
  if (!request || linking.value || !items.length) return
  linking.value = true
  failures.value = []
  const refused: { key: string; text: string; item: PickerItem }[] = []
  for (const item of items) {
    const reason = await request.link(item)
    if (reason) refused.push({ key: itemKey(item), text: t('projects.link.notLinked', { record: item.label, reason }), item })
  }
  linking.value = false
  if (linkRequest.value !== request) return
  if (!refused.length) {
    window.closeModals?.()
    return
  }
  failures.value = refused
  chosen.value = new Map(refused.map(({ key, item }) => [key, item]))
}

/** Enter links one record at once. With a choice made, it adds the record to the choice, and never takes one out. */
function take(item: PickerItem | undefined): void {
  if (!item || linking.value || isLinked(item) || has(item)) return
  if (chosen.value.size) toggle(item)
  else void link([item])
}

function onKey(event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented) return
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    void link([...chosen.value.values()])
    return
  }
  const target = event.target as HTMLElement
  const row = target.matches('.link-row input') ? target.closest<HTMLElement>('[data-key]') : null
  if (event.key === 'Enter' && row) {
    event.preventDefault()
    take(shown.value.find((item) => itemKey(item) === row.dataset.key))
    return
  }
  if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const stops = [field(), ...boxes()].filter((stop) => !!stop)
  const at = stops.indexOf(target as HTMLInputElement)
  if (at < 0) return
  event.preventDefault()
  stops[(at + (event.key === 'ArrowDown' ? 1 : -1) + stops.length) % stops.length]?.focus()
}

function reset(): void {
  term.value = termBefore = ''
  limit.value = PAGE
  chosen.value = new Map()
  showsChosen.value = linking.value = false
  inside.value = null
  failures.value = []
}

useDialogLifecycle({
  opened: reset,
  focusInitial: () => field()?.focus(),
  closed: () => {
    reset()
    linkRequest.value = null
  },
  dismissInnerLayer: () => {
    if (showsChosen.value) showChosen(false)
    else if (inside.value) leavePassages()
    else return false
    return true
  },
})
</script>

<template>
  <form ref="root" class="link-records" @submit.prevent @keydown.capture="onKey">
    <!-- The unsaved-changes question compares fields, and the list shows only a part of the choice. -->
    <input type="hidden" name="link-records-chosen" :value="[...chosen.keys()].join(' ')">
    <p v-if="linkRequest?.context" class="link-records__context">{{ linkRequest.context }}</p>
    <div v-if="inside && !showsChosen" class="link-records__inside">
      <PrksButton icon="arrow-left" @click="leavePassages">{{ t('common.action.back') }}</PrksButton>
      <strong>{{ inside.work.label }}</strong>
    </div>
    <PrksNameFilter
      v-show="!showsChosen"
      v-model="term"
      :input-id="SEARCH_ID"
      :label="t(inside ? 'projects.link.searchPassages' : 'work.notes.pickerSearch')"
      :placeholder="t(inside ? 'projects.link.searchPassages' : 'work.notes.pickerSearch')"
      @submit="take(active)"
    />
    <PrksInlineMessage v-for="failure in failures" :key="failure.key" tone="error" status>{{ failure.text }}</PrksInlineMessage>
    <PrksInlineMessage v-if="inside?.state === 'failed'" tone="error" status>
      {{ t('projects.readFailed') }}
      <PrksButton size="sm" icon="refresh-cw" @click="openPassages(inside.work)">{{ t('common.action.retry') }}</PrksButton>
    </PrksInlineMessage>
    <PrksInlineMessage v-if="inside?.unread && !showsChosen" tone="warning">{{ t('passages.unread') }}</PrksInlineMessage>
    <p class="link-records__status" role="status">{{ status }}</p>
    <ul class="link-records__list" :aria-label="t(showsChosen ? 'projects.link.chosenRecords' : 'projects.link.records')">
      <li
        v-for="item in shown"
        :key="itemKey(item)"
        class="link-row"
        :class="{ 'link-row--chosen': has(item), 'link-row--linked': isLinked(item) }"
        :data-key="itemKey(item)"
      >
        <label class="link-row__main">
          <input
            type="checkbox"
            :checked="has(item) || isLinked(item)"
            :disabled="linking || isLinked(item)"
            @change="toggle(item)"
          >
          <span class="link-row__text">
            <span class="link-row__name">{{ item.label }}</span>
            <span v-if="detail(item)" class="link-row__detail" :class="{ 'link-row__detail--quote': item.passage && !showsChosen }">{{ detail(item) }}</span>
          </span>
          <PrksIcon v-if="item === active" name="corner-down-left" size="sm" class="link-row__enter" />
          <span class="link-row__kind">
            {{ item.kind }}
            <span v-if="isLinked(item)" class="link-row__held">{{ t('projects.link.linked') }}</span>
          </span>
        </label>
        <PrksButton
          v-if="item.pickType === 'work' && !showsChosen"
          size="sm"
          class="link-row__passages"
          :aria-label="t('projects.link.passagesOf', { record: item.label })"
          @click="openPassages(item)"
        >
          {{ t('projects.choosePassage') }}
          <PrksIcon name="chevron-right" size="sm" />
        </PrksButton>
      </li>
    </ul>
    <PrksButton v-if="listed.length > limit" @click="limit += PAGE">{{ t('common.action.loadMore') }}</PrksButton>
    <Teleport defer :to="`#${LINK_RECORDS_MODAL}-footer`">
      <PrksButton
        v-if="chosen.size"
        variant="ghost"
        class="link-records__count"
        data-link-records="chosen"
        :icon="showsChosen ? 'arrow-left' : 'list-checks'"
        :aria-pressed="showsChosen"
        @click="showChosen(!showsChosen)"
      >
        {{ t('projects.link.chosen', { count: chosen.size }) }}
      </PrksButton>
      <span class="prks-sr-only" role="status">{{ chosen.size ? t('projects.link.chosen', { count: chosen.size }) : '' }}</span>
      <PrksButton
        variant="primary"
        data-link-records="link"
        :disabled="!chosen.size"
        :busy="linking"
        :busy-label="t('createForms.roleLink.linking')"
        @click="link([...chosen.values()])"
      >
        {{ chosen.size ? t('projects.link.linkCount', { count: chosen.size }) : t('projects.link.linkRecords') }}
      </PrksButton>
    </Teleport>
  </form>
</template>

<style scoped>
.link-records { display: flex; flex: 1; flex-direction: column; gap: var(--space-sm); min-width: 0; min-height: 0; }
.link-records > :not(.link-records__list) { flex: none; }
.link-records__context { margin: 0; color: var(--text-secondary); overflow-wrap: anywhere; }
.link-records__inside { display: flex; align-items: center; gap: var(--space-sm); overflow-wrap: anywhere; }
.link-records__status { margin: 0; color: var(--text-secondary); }
.link-records__status:empty { position: absolute; }
.link-records__list {
  flex: 1 1 0;
  min-height: 7rem;
  margin: 0 calc(-1 * var(--space-md));
  padding: 0;
  overflow: auto;
  overscroll-behavior: contain;
  list-style: none;
}
.link-row { display: flex; align-items: center; border-bottom: 1px solid var(--border); }
.link-row:last-child { border-bottom: 0; }
.link-row--chosen { background: var(--surface-selected); }
.link-row:not(.link-row--linked):hover { background-image: linear-gradient(var(--hover-overlay), var(--hover-overlay)); }
.link-row__main {
  display: flex;
  flex: 1 1 auto;
  align-items: flex-start;
  gap: var(--space-md);
  min-width: 0;
  margin: 0;
  padding: var(--space-sm) var(--space-md);
  font-weight: inherit;
  cursor: pointer;
}
.link-row--linked .link-row__main { cursor: default; color: var(--text-secondary); }
.link-row__main > input { flex: none; width: auto; margin: 3px 0 0; }
.link-row__text { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }
.link-row__name { font-weight: var(--weight-semibold); }
.link-row__detail {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.link-row__detail--quote { display: block; max-height: 8em; overflow: auto; }
.link-row__kind { display: flex; flex: none; flex-direction: column; align-items: flex-end; color: var(--text-secondary); font-size: var(--text-sm); }
.link-row__enter { flex: none; margin-top: 3px; color: var(--text-secondary); }
.link-row__held { font-weight: var(--weight-semibold); }
.link-row__passages { flex: none; margin-inline-end: var(--space-md); }
.link-records__count { order: -1; margin-inline-end: auto; font-weight: var(--weight-semibold); }
@media (max-width: 900px), (any-pointer: coarse) {
  .link-row__main { min-height: 44px; }
  .link-row__passages { min-height: 44px; }
}
@media (max-width: 480px) {
  .link-records__count { flex-basis: 100%; justify-content: flex-start; padding-inline: 0; }
  .link-row { flex-wrap: wrap; }
  .link-row__main { flex-basis: 100%; }
  .link-row__passages { margin-inline-start: calc(2 * var(--space-md) + 1rem); margin-block-end: var(--space-xs); }
}
</style>
