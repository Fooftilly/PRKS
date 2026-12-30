<script setup lang="ts">
/** A Folder to move files to, or Tags to add or remove. */
import { computed, nextTick, onMounted, reactive, ref, shallowRef, useTemplateRef } from 'vue'
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import LookIcon from '../looks/LookIcon.vue'
import { lookOf, type Look } from '../looks/looks'
import { nameFilterKey, nameMatches, nameRank, sameSpelling } from '../name-filter'
import ChoiceSearch from './ChoiceSearch.vue'
import { filesText, selection, targetIds, type BulkTag, type SheetPart } from './selection'

interface CatalogRow extends BulkTag {
  readonly title?: string
  readonly parent_id?: string | null
  readonly aliases?: readonly string[]
}

interface Choice {
  readonly id: string
  readonly title: string
  readonly key: string
  /** Of a Folder: where it is, with its own name at the end. */
  readonly path: string
  readonly pathKey: string
  readonly parent: string
  readonly look: Look | null
  readonly aliases: readonly { readonly text: string; readonly key: string }[]
}

const props = defineProps<{ kind: 'folder' | 'tags' }>()
const folders = props.kind === 'folder'

const state = ref<'loading' | 'failed' | 'ready'>('loading')
const cached = ref(false)
const choices = shallowRef<readonly Choice[]>([])
const tags = shallowRef<ReadonlyMap<string, BulkTag>>(new Map())
const query = ref('')
const folder = ref<string | null>(null)
const chosen = reactive(new Set<string>())
/** The tags that the one file has now. */
const held = reactive(new Set<string>())
const removes = ref(false)
const selectedOnly = ref(false)
const search = ref<InstanceType<typeof ChoiceSearch> | null>(null)
const list = useTemplateRef<HTMLElement>('list')
const forFile = computed(() => !!selection.value.file)
const files = computed(() => filesText(targetIds().length))

function choice(row: CatalogRow, byId: ReadonlyMap<string, CatalogRow>): Choice {
  const title = (folders ? row.title : row.name) || t(folders ? 'bulk.folder' : 'bulk.tag')
  const pathOf = (id: string): string => window.prksFolderPathLabel?.(id, byId) || byId.get(id)?.title || t('bulk.folder')
  const path = folders ? pathOf(row.id) : ''
  return {
    id: String(row.id), title, key: nameFilterKey(title), path, pathKey: nameFilterKey(path),
    parent: folders && row.parent_id && byId.has(row.parent_id) ? pathOf(row.parent_id) : '',
    look: folders ? lookOf(row) : null,
    aliases: (row.aliases ?? []).map((text) => ({ text, key: nameFilterKey(text) })),
  }
}

async function load(): Promise<void> {
  state.value = 'loading'
  try {
    const read = (folders ? window.fetchFolders : window.fetchTags) as unknown as
      ((options: object) => Promise<{ rows: CatalogRow[]; source: string } | null>) | undefined
    const answer = await read?.({ requireAvailable: true, withSource: true })
    if (!Array.isArray(answer?.rows)) throw new Error('The catalogue is not available.')
    const file = selection.value.file
    const now = !folders && file ? await file.readTags() : []
    const byId = new Map(answer.rows.map((row) => [row.id, row]))
    choices.value = answer.rows.map((row) => choice(row, byId))
      .sort((a, b) => window.prksCompareNames(a.path || a.title, b.path || b.title))
    tags.value = new Map(folders ? [] : answer.rows.map(({ id, name, color }) => [String(id), { id, name, color }]))
    now.forEach((id) => { held.add(id); chosen.add(id) })
    cached.value = answer.source === 'cache' || answer.source === 'stale-cache'
    state.value = 'ready'
  } catch {
    state.value = 'failed'
    return
  }
  await nextTick()
  if (document.activeElement?.id === 'prks-bulk-sheet-title' && window.matchMedia?.('(pointer: fine)').matches) search.value?.focus()
}
onMounted(load)

/** A match on an alternate name shows that name. */
const found = computed(() => {
  const needle = nameFilterKey(query.value)
  const rows = selectedOnly.value ? choices.value.filter(({ id }) => chosen.has(id)) : choices.value
  if (!needle) return rows.map((row) => ({ row, alias: '' }))
  const hits: { row: Choice; alias: string; rank: number }[] = []
  for (const row of rows) {
    let rank = nameRank(row.key, needle)
    let alias = ''
    for (const other of row.aliases) {
      const otherRank = nameRank(other.key, needle)
      if (otherRank < rank) {
        rank = otherRank
        alias = other.text
      }
    }
    if (rank === 3 && !(row.path && nameMatches(row.pathKey, needle))) continue
    const spelled = !rank && [row.title, ...row.aliases.map(({ text }) => text)].some((text) => sameSpelling(text, query.value))
    hits.push({ row, alias, rank: spelled ? -1 : rank })
  }
  return hits.sort((a, b) => a.rank - b.rank)
})

const foundText = computed(() => {
  const count = found.value.length
  if (count) return t(folders ? 'bulk.folderCount' : 'bulk.tagCount', { count })
  return t(folders ? 'folders.tree.noMatch' : 'bulk.noTagMatches')
})

function find(text: string): void {
  query.value = text
  selectedOnly.value = false
  if (list.value) list.value.scrollTop = 0
  // A destination that is out of sight must not be the one that Apply uses.
  if (folder.value !== null && (text || folder.value) && !found.value.some(({ row }) => row.id === folder.value)) folder.value = null
}

function toList(event: KeyboardEvent): void {
  const first = event.isComposing || !query.value.trim() ? null : list.value?.querySelector('input')
  if (!first) return
  event.preventDefault()
  first.focus()
}

function toggleReview(): void {
  selectedOnly.value = !selectedOnly.value
  query.value = ''
  if (list.value) list.value.scrollTop = 0
}

async function mark(id: string, on: boolean): Promise<void> {
  if (on) chosen.add(id)
  else chosen.delete(id)
  if (!chosen.size) selectedOnly.value = false
  if (!selectedOnly.value || on) return
  // Its row goes: the focus stays in the list.
  await nextTick()
  list.value?.querySelector<HTMLElement>('input:checked')?.focus()
}

/** The tags of the one file that the marks add or remove. */
const changed = computed(() => [...tags.value.values()]
  .map((tag) => ({ tag, present: chosen.has(String(tag.id)) }))
  .filter(({ tag, present }) => held.has(String(tag.id)) !== present))
const place = computed(() => choices.value.find(({ id }) => id === folder.value)?.path ?? '')

function confirmText(): string {
  if (folders) {
    if (state.value !== 'ready') return t('bulk.confirm.foldersUnavailable')
    if (folder.value === null) return t('bulk.confirm.chooseFolder')
    if (!folder.value) return t('bulk.confirm.removeFolder', { files: files.value })
    return t('bulk.confirm.move', { files: files.value, folder: place.value })
  }
  if (state.value !== 'ready') return t('bulk.confirm.tagsUnavailable')
  if (forFile.value) {
    return changed.value.length ? t('bulk.confirm.fileTags', { count: changed.value.length }) : t('bulk.confirm.chooseFileTags')
  }
  if (!chosen.size) return t('bulk.confirm.chooseTags')
  return t(removes.value ? 'bulk.confirm.removeTags' : 'bulk.confirm.addTags', {
    tags: t('bulk.tagCount', { count: chosen.size }), files: files.value,
  })
}

async function apply(): Promise<void> {
  if (folders) {
    const id = folder.value ?? ''
    const folderName = place.value
    if (forFile.value) await window.prksWorkSelectionSubmitFile?.((file) => file.move(id, folderName))
    else await window.prksWorkSelectionSubmitPayload?.({ work_ids: targetIds(), action: 'move_folder', folder_id: id || null }, { folder: folderName })
    return
  }
  if (forFile.value) {
    await window.prksWorkSelectionSubmitFile?.((file, saved) => file.saveTags(changed.value, (tag, present) => {
      saved()
      if (present) held.add(String(tag.id))
      else held.delete(String(tag.id))
    }))
    return
  }
  const [only] = chosen
  await window.prksWorkSelectionSubmitPayload?.(
    { work_ids: targetIds(), action: removes.value ? 'remove_tags' : 'add_tags', tag_ids: [...chosen] },
    { tag: chosen.size === 1 && only ? tags.value.get(only)?.name : '', tags: tags.value },
  )
}

defineExpose<SheetPart>({
  get ready() {
    if (state.value !== 'ready') return false
    if (folders) return folder.value !== null
    return forFile.value ? changed.value.length > 0 : chosen.size > 0
  },
  get confirm() { return confirmText() },
  get problem() { return state.value === 'failed' ? t(folders ? 'bulk.load.foldersFailed' : 'bulk.load.tagsFailed') : '' },
  apply,
})
</script>

<template>
  <p v-if="state === 'loading'" class="meta-row">{{ t(folders ? 'bulk.load.folders' : 'bulk.load.tags') }}</p>
  <PrksButton v-else-if="state === 'failed'" :data-bulk-retry="kind" @click="load">
    {{ t(folders ? 'bulk.load.retryFolders' : 'bulk.load.retryTags') }}
  </PrksButton>
  <template v-else>
    <p v-if="cached" class="meta-row">{{ t(folders ? 'bulk.load.cachedFolders' : 'bulk.load.cachedTags') }}</p>
    <p v-if="!folders && !choices.length" class="meta-row">{{ t('bulk.emptyTags') }}</p>
    <template v-else>
      <div v-if="!folders && !forFile" class="prks-segmented prks-segmented--normal prks-bulk-tag-op" role="group" :aria-label="t('bulk.tagOperation')">
        <button type="button" class="prks-segmented__btn" :class="{ 'prks-segmented__btn--active': !removes }" data-tag-op="add" :aria-pressed="!removes" @click="removes = false">{{ t('bulk.addTags') }}</button>
        <button type="button" class="prks-segmented__btn" :class="{ 'prks-segmented__btn--active': removes }" data-tag-op="remove" :aria-pressed="removes" @click="removes = true">{{ t('bulk.removeTags') }}</button>
      </div>
      <ChoiceSearch
        v-if="choices.length"
        ref="search"
        :model-value="query"
        :label="t(folders ? 'folders.library.searchFolders' : 'tags.searchTags')"
        :found="foundText"
        @update:model-value="find"
        @down="toList"
      >
        <PrksButton v-if="!folders" size="sm" data-bulk-review :disabled="!chosen.size" @click="toggleReview">
          {{ t(selectedOnly ? 'bulk.showAll' : 'bulk.showSelected') }}
        </PrksButton>
      </ChoiceSearch>
      <div ref="list" class="prks-bulk-choice-list" :class="{ 'prks-bulk-choice-list--long': choices.length > 5 }">
        <label v-if="folders && !query" class="prks-bulk-choice">
          <input v-model="folder" type="radio" name="prks-bulk-folder" value="">
          <span class="prks-bulk-folder-label">{{ t('bulk.noFolder') }}</span>
        </label>
        <label v-for="{ row, alias } in found" :key="row.id" class="prks-bulk-choice">
          <input v-if="folders" v-model="folder" type="radio" name="prks-bulk-folder" :value="row.id">
          <input
            v-else
            type="checkbox"
            name="prks-bulk-tag"
            :value="row.id"
            :checked="chosen.has(row.id)"
            @change="mark(row.id, ($event.target as HTMLInputElement).checked)"
          >
          <LookIcon v-if="row.look" :color="row.look.color" :symbol="row.look.symbol" fallback="folder" size="nav" />
          <span>
            <span :class="folders ? 'prks-bulk-folder-label' : 'prks-bulk-tag-label'">{{ row.title }}</span>
            <span v-if="row.parent" class="prks-bulk-choice-detail">{{ row.parent }}</span>
            <span v-if="alias" class="prks-bulk-choice-detail" data-tag-alias>{{ alias }}</span>
          </span>
        </label>
      </div>
    </template>
  </template>
</template>
